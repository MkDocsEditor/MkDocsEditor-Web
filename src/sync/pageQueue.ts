import { idbDatabase } from './idb'
import type { UploadOwner } from './uploadQueue'

/**
 * Pages and folders this browser created that the server does not have yet
 * (`docs/offline-resources.md` of the backend, sections 7 and 20, with the stable ids of
 * `docs/stable-ids.md` section 7): one record each, keyed by its reservation id, which is also the
 * id of the item, here and on the server. The text of a page is its stored copy (`offlineStore`)
 * under that id, with the placeholder epoch `local:<reservationId>` until the server adopted it.
 *
 * A database of its own, `mkdocseditor-pages`, next to the files of `mkdocseditor-uploads`, so that
 * neither needs an upgrade of the other.
 */
export interface StagedPage {
  /** UUID v4 made here: the id of the page or folder. */
  reservationId: string
  type: 'document' | 'section'
  /** The intended path, relative to the docs folder (`garten/beete.md`, `garten/neu`). */
  path: string
  owner: UploadOwner
  /** `staged` until the server answers `done`; `rejected` with `reason`. */
  state: 'staged' | 'done' | 'rejected'
  reason?: string
  message?: string
  /** A registration was sent: its answer may have been lost, so the server may have the item. */
  sent?: boolean
  /** From the server's answer. */
  finalPath?: string
  /**
   * The id of the answer: the reservation id, except for a folder that joined a folder the server
   * had at its path already.
   */
  finalId?: string
  /** Pages: the epoch of the adopted page and the heads it adopted. */
  epoch?: string
  heads?: string[]
  renamed?: boolean
  /** Pages: the answer is in the stored copy (or the open session took it). */
  applied?: boolean
  /**
   * Pages the server adopted: text typed since the registration may not be there yet. Set with
   * `applied`, gone once a session saw the server have it all (`unsentPages.ts`).
   */
  unsent?: boolean
  /**
   * Why the server will never take the text of an `unsent` page as it is: it is not tried again
   * on its own. `stuckClosed`: the user closed its notice.
   */
  stuck?: 'too-large' | 'read-only' | 'refused'
  stuckClosed?: boolean
  /** The ids this item had before it registered again under a new one, the oldest first. */
  formerIds?: string[]
  /**
   * Pages whose latest text the browser did not store: it is only in the memory of this tab
   * (`TAB_ID`). While that tab lives, only it registers the page and sends its text; for the
   * others the page is neither lost nor synced.
   */
  memoryTab?: string
  /**
   * Pages that register again under a new reservation id (`page-deleted`, `id-exists`,
   * `changed`, `foreign-reservation`): the new id. Whoever holds the stored copy moves it there,
   * then the record takes the new id.
   */
  renewTo?: string
  /** The user closed the notice of its rejection, or of its new name (`landedElsewhere`). */
  dismissed?: boolean
  /** Being discarded: the session of the page stops writing its copy. */
  discarded?: boolean
  doneAt?: number
  createdAt: number
  updatedAt: number
}

/** The change of a record once the server has all of its page. */
export const SENT: Partial<StagedPage> = {
  unsent: undefined,
  stuck: undefined,
  stuckClosed: undefined,
}

/** The epoch of a page this browser created, until the server adopted it: never sent. */
export function placeholderEpoch(reservationId: string): string {
  return `${PLACEHOLDER_PREFIX}${reservationId}`
}

/** Whether a stored epoch is the placeholder of a page the server does not have yet. */
export function isPlaceholderEpoch(epoch: string | null | undefined): boolean {
  return epoch?.startsWith(PLACEHOLDER_PREFIX) === true
}

const PLACEHOLDER_PREFIX = 'local:'

/**
 * Whether the name of a page was taken when the server created it, so it got another one
 * (`Beete-2.md`): its creator hears of it. A folder that moved meanwhile takes its pages along,
 * under their names.
 */
export function landedElsewhere(record: StagedPage): boolean {
  if (record.type !== 'document' || record.state !== 'done' || !record.finalPath) return false
  return record.finalPath.split('/').pop() !== record.path.split('/').pop()
}

/** A change of a record: fields to set, or a function of the current record (null: none). */
export type PageChange = Partial<StagedPage> | ((record: StagedPage) => Partial<StagedPage> | null)

export interface PageQueue {
  all(): Promise<StagedPage[]>
  get(reservationId: string): Promise<StagedPage | undefined>
  put(record: StagedPage): Promise<void>
  /** Changes a record in one transaction; undefined when it is gone. */
  patch(reservationId: string, change: PageChange): Promise<StagedPage | undefined>
  remove(reservationId: string): Promise<StagedPage | undefined>
  /**
   * Puts what `next` makes of the record `oldId` in its place, in one transaction (a new
   * reservation id). Undefined when the record is gone or `next` gives null.
   */
  replace(
    oldId: string,
    next: (record: StagedPage) => StagedPage | null,
  ): Promise<StagedPage | undefined>
  /** Tells other tabs that the stored copy of a page changed: one that only reads it follows. */
  copySaved(): void
  /** Called when the queue or a copy changed, `remote` when another tab changed it. */
  onChange(listener: (remote: boolean) => void): () => void
}

function applyChange(record: StagedPage, change: PageChange): StagedPage | null {
  const fields = typeof change === 'function' ? change(record) : change
  return fields ? { ...record, ...fields, updatedAt: Date.now() } : null
}

/** The queue in memory, for browsers without IndexedDB (private mode) and for tests. */
export function memoryPageQueue(): PageQueue {
  const records = new Map<string, StagedPage>()
  const listeners = new Set<(remote: boolean) => void>()
  const changed = () => listeners.forEach((listener) => listener(false))
  return {
    all: async () => [...records.values()].map((r) => structuredClone(r)),
    get: async (id) => {
      const record = records.get(id)
      return record && structuredClone(record)
    },
    put: async (record) => {
      records.set(record.reservationId, structuredClone(record))
      changed()
    },
    patch: async (id, change) => {
      const record = records.get(id)
      if (!record) return undefined
      const next = applyChange(record, change)
      if (!next) return structuredClone(record)
      records.set(id, structuredClone(next))
      changed()
      return structuredClone(next)
    },
    remove: async (id) => {
      const record = records.get(id)
      if (!record) return undefined
      records.delete(id)
      changed()
      return record
    },
    replace: async (oldId, next) => {
      const record = records.get(oldId)
      const replaced = record && next(structuredClone(record))
      if (!replaced) return undefined
      records.delete(oldId)
      records.set(replaced.reservationId, structuredClone(replaced))
      changed()
      return structuredClone(replaced)
    },
    copySaved: changed,
    onChange: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

const DB_NAME = 'mkdocseditor-pages'
const STORE = 'queue'
const CHANNEL = 'mkdocseditor-pages'

/** The queue in IndexedDB. */
export function indexedDbPageQueue(): PageQueue {
  const { transact, transactAll } = idbDatabase(DB_NAME, 1, (database) => {
    database.createObjectStore(STORE, { keyPath: 'reservationId' })
  })
  const listeners = new Set<(remote: boolean) => void>()
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL)
  if (channel) channel.onmessage = () => listeners.forEach((listener) => listener(true))
  const told = () => {
    listeners.forEach((listener) => listener(false))
    channel?.postMessage('changed')
  }
  return {
    all: () => transact(STORE, 'readonly', (store) => store.getAll() as IDBRequest<StagedPage[]>),
    get: (id) =>
      transact(STORE, 'readonly', (store) => store.get(id) as IDBRequest<StagedPage | undefined>),
    async put(record) {
      await transact(STORE, 'readwrite', (store) => store.put(record))
      told()
    },
    async patch(id, change) {
      let changed = false
      const next = await transactAll<StagedPage | undefined>(
        [STORE],
        'readwrite',
        (transaction, finish) => {
          const store = transaction.objectStore(STORE)
          const read = store.get(id) as IDBRequest<StagedPage | undefined>
          read.onsuccess = () => {
            const record = read.result
            if (!record) return finish(undefined)
            const updated = applyChange(record, change)
            if (!updated) return finish(record)
            changed = true
            store.put(updated).onsuccess = () => finish(updated)
          }
        },
      )
      if (changed) told()
      return next
    },
    async remove(id) {
      const removed = await transactAll<StagedPage | undefined>(
        [STORE],
        'readwrite',
        (transaction, finish) => {
          const store = transaction.objectStore(STORE)
          const read = store.get(id) as IDBRequest<StagedPage | undefined>
          read.onsuccess = () => {
            finish(read.result)
            if (read.result) store.delete(id)
          }
        },
      )
      if (removed) told()
      return removed
    },
    async replace(oldId, next) {
      const replaced = await transactAll<StagedPage | undefined>(
        [STORE],
        'readwrite',
        (transaction, finish) => {
          const store = transaction.objectStore(STORE)
          const read = store.get(oldId) as IDBRequest<StagedPage | undefined>
          read.onsuccess = () => {
            const record = read.result && next(read.result)
            if (!record) return finish(undefined)
            store.delete(oldId)
            store.put(record).onsuccess = () => finish(record)
          }
        },
      )
      if (replaced) told()
      return replaced
    },
    copySaved: () => channel?.postMessage('copy'),
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

let queue: PageQueue | null = null

/** The queue of this browser; in memory where IndexedDB is missing. */
export function pageQueue(): PageQueue {
  queue ??= typeof indexedDB === 'undefined' ? memoryPageQueue() : indexedDbPageQueue()
  return queue
}

/** For tests: another queue, or a fresh one in memory. */
export function setPageQueue(next: PageQueue | null): void {
  queue = next
}
