import type { ReservationDocument } from '@/api'

import { idbDatabase } from './idb'

/**
 * Files this browser added that the server does not have yet (`docs/offline-resources.md` of the
 * backend, sections 4 and 20): one record per file in the store `queue`, its bytes by sha256 in
 * `blobs`. A database of its own, `mkdocseditor-uploads`, which survives reloads and sign-outs.
 */
export interface StagedUpload {
  /** UUID v4 made here: the idempotency key of everything that follows. */
  reservationId: string
  type: 'resource'
  /** The intended path, relative to the docs folder. */
  path: string
  /** The bytes' hash; empty once the record is `cancelled` (its bytes are gone). */
  sha256: string
  size: number
  mimeType: string
  mode: 'create'
  /** The pages a link to the file was inserted into. */
  documents: ReservationDocument[]
  /** Only this account on this server registers and sends it. */
  owner: UploadOwner
  /**
   * `staged` → `registered` → `uploading` → `done`, or `rejected` (+ `reason`). `staged` also
   * after a change that needs a new registration. `cancelled`: given up, its bytes are gone, and
   * the server still has to hear of it (`cancel`).
   */
  state: 'staged' | 'registered' | 'uploading' | 'done' | 'rejected' | 'cancelled'
  reason?: string
  message?: string
  /** From the server's answer; final until a move changes them. */
  finalPath?: string
  finalId?: string
  /** Bytes the server has. */
  received?: number
  /** Uploads the server refused for a wrong sha256, in a row. */
  hashFailures?: number
  /** The user closed the notice of its rejection; the file stays until they act. */
  dismissed?: boolean
  /**
   * The tab that holds the bytes in memory, when the browser refused to store them (`TAB_ID`):
   * only that tab can send them.
   */
  memoryTab?: string
  /**
   * A `cancelled` record: `owner` when its account cancels it (`DELETE /reservations/{id}/`),
   * `hash` when another account discarded it, which proves it may with the hash (`cancelHash`).
   */
  cancel?: 'owner' | 'hash'
  cancelHash?: string
  createdAt: number
  updatedAt: number
}

export interface UploadOwner {
  /** The API base URL. */
  server: string
  /** `accountKey()`: empty on a server without login. */
  account: string
}

/** A change of a record: fields to set, or a function of the current record (null: none). */
export type RecordChange =
  Partial<StagedUpload> | ((record: StagedUpload) => Partial<StagedUpload> | null)

export interface UploadQueue {
  all(): Promise<StagedUpload[]>
  get(reservationId: string): Promise<StagedUpload | undefined>
  /**
   * Adds a record with its bytes, both in one transaction. `memory` when the browser refused to
   * store the bytes: the record then names this tab (`memoryTab`), the only one that has them.
   * Without `allowMemory` (offline) that rejects instead, and nothing is added.
   */
  stage(record: StagedUpload, blob: Blob, allowMemory?: boolean): Promise<'stored' | 'memory'>
  /**
   * Changes a record in one transaction and resolves with the new record; does nothing and
   * resolves with undefined when it is gone (cancelled meanwhile). Bytes that no record uses any
   * more go in the same transaction.
   */
  patch(reservationId: string, change: RecordChange): Promise<StagedUpload | undefined>
  /** Removes a record, and its bytes when no other record uses them, in one transaction. */
  remove(reservationId: string): Promise<StagedUpload | undefined>
  /** Writes a record as it is: for tests. */
  put(record: StagedUpload): Promise<void>
  blob(sha256: string): Promise<Blob | undefined>
  /**
   * Called when the queue changed, `remote` when another tab changed it. Returns the unsubscribe
   * function.
   */
  onChange(listener: (remote: boolean) => void): () => void
}

export function sameOwner(a: UploadOwner, b: UploadOwner): boolean {
  return a.server === b.server && a.account === b.account
}

/** This tab, for the bytes only it holds (`memoryTab`). */
export const TAB_ID = typeof crypto === 'undefined' ? 'tab' : crypto.randomUUID()

const TAB_LOCK_PREFIX = 'mkdocseditor-tab-'
let tabLockHeld = false

/** Holds the lock of this tab while it lives, so other tabs can tell it is open (`tabAlive`). */
function holdTabLock(): void {
  if (tabLockHeld || typeof navigator === 'undefined' || !navigator.locks) return
  tabLockHeld = true
  void navigator.locks
    .request(`${TAB_LOCK_PREFIX}${TAB_ID}`, () => new Promise<void>(() => undefined))
    .catch((error: unknown) => {
      tabLockHeld = false
      console.warn('mkdocseditor: could not hold the lock of this tab', error)
    })
}

/** Whether the tab `tabId` is still open. True where the browser cannot tell. */
export async function tabAlive(tabId: string): Promise<boolean> {
  if (tabId === TAB_ID) return true
  if (typeof navigator === 'undefined' || !navigator.locks) return true
  const { held = [] } = await navigator.locks.query()
  return held.some((lock) => lock.name === `${TAB_LOCK_PREFIX}${tabId}`)
}

function applyChange(record: StagedUpload, change: RecordChange): StagedUpload | null {
  const fields = typeof change === 'function' ? change(record) : change
  return fields ? { ...record, ...fields, updatedAt: Date.now() } : null
}

const DB_NAME = 'mkdocseditor-uploads'
const CHANNEL = 'mkdocseditor-uploads'

/** The queue in memory, for browsers without IndexedDB (private mode) and for tests. */
export function memoryUploadQueue(): UploadQueue {
  const records = new Map<string, StagedUpload>()
  const blobs = new Map<string, Blob>()
  const listeners = new Set<(remote: boolean) => void>()
  const changed = () => listeners.forEach((listener) => listener(false))
  const dropUnused = (sha256: string) => {
    if (sha256 && ![...records.values()].some((r) => r.sha256 === sha256)) blobs.delete(sha256)
  }
  return {
    all: async () => [...records.values()].map((r) => structuredClone(r)),
    get: async (id) => {
      const record = records.get(id)
      return record && structuredClone(record)
    },
    stage: async (record, blob) => {
      blobs.set(record.sha256, blob)
      records.set(record.reservationId, structuredClone({ ...record, memoryTab: TAB_ID }))
      changed()
      return 'memory'
    },
    patch: async (id, change) => {
      const record = records.get(id)
      if (!record) return undefined
      const next = applyChange(record, change)
      if (!next) return structuredClone(record)
      records.set(id, structuredClone(next))
      if (next.sha256 !== record.sha256) dropUnused(record.sha256)
      changed()
      return structuredClone(next)
    },
    remove: async (id) => {
      const record = records.get(id)
      if (!record) return undefined
      records.delete(id)
      dropUnused(record.sha256)
      changed()
      return record
    },
    put: async (record) => {
      records.set(record.reservationId, structuredClone(record))
      changed()
    },
    blob: async (sha256) => blobs.get(sha256),
    onChange: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

/** The queue in IndexedDB; exported for tests. */
export function indexedDbUploadQueue(): UploadQueue {
  const { transact, transactAll } = idbDatabase(DB_NAME, 1, (database) => {
    const queue = database.createObjectStore('queue', { keyPath: 'reservationId' })
    queue.createIndex('sha256', 'sha256')
    database.createObjectStore('blobs')
  })
  // bytes the browser refused to store (quota), kept while the tab is open
  const memoryBlobs = new Map<string, Blob>()
  const listeners = new Set<(remote: boolean) => void>()
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL)
  if (channel) channel.onmessage = () => listeners.forEach((listener) => listener(true))
  const told = () => {
    listeners.forEach((listener) => listener(false))
    channel?.postMessage('changed')
  }

  /**
   * In a transaction over both stores: drops the stored bytes `sha256` when no record uses them
   * any more. Resolves (through `then`) with whether they went, for the bytes in memory.
   */
  const dropIfUnused = (
    transaction: IDBTransaction,
    sha256: string,
    then: (dropped: boolean) => void,
  ) => {
    if (!sha256) return then(false)
    const count = transaction.objectStore('queue').index('sha256').count(sha256)
    count.onsuccess = () => {
      if (count.result > 0) return then(false)
      transaction.objectStore('blobs').delete(sha256)
      then(true)
    }
  }

  return {
    all: () =>
      transact('queue', 'readonly', (store) => store.getAll() as IDBRequest<StagedUpload[]>),
    get: (id) =>
      transact(
        'queue',
        'readonly',
        (store) => store.get(id) as IDBRequest<StagedUpload | undefined>,
      ),
    async stage(record, blob, allowMemory = true) {
      try {
        await transactAll<void>(['queue', 'blobs'], 'readwrite', (transaction, finish) => {
          transaction.objectStore('blobs').put(blob, record.sha256)
          transaction.objectStore('queue').put(record)
          finish()
        })
        told()
        return 'stored'
      } catch (error) {
        if (!allowMemory) throw error
        console.warn('mkdocseditor: the browser did not store a file, it stays in memory', error)
      }
      memoryBlobs.set(record.sha256, blob)
      holdTabLock()
      await transact('queue', 'readwrite', (store) => store.put({ ...record, memoryTab: TAB_ID }))
      told()
      return 'memory'
    },
    async patch(id, change) {
      let dropped = ''
      const next = await transactAll<StagedUpload | undefined>(
        ['queue', 'blobs'],
        'readwrite',
        (transaction, finish) => {
          const queue = transaction.objectStore('queue')
          const read = queue.get(id) as IDBRequest<StagedUpload | undefined>
          read.onsuccess = () => {
            const record = read.result
            if (!record) return finish(undefined)
            const changed = applyChange(record, change)
            if (!changed) return finish(record)
            queue.put(changed).onsuccess = () => {
              finish(changed)
              if (changed.sha256 !== record.sha256)
                dropIfUnused(transaction, record.sha256, (gone) => {
                  if (gone) dropped = record.sha256
                })
            }
          }
        },
      )
      if (dropped) memoryBlobs.delete(dropped)
      if (next) told()
      return next
    },
    async remove(id) {
      let dropped = ''
      const removed = await transactAll<StagedUpload | undefined>(
        ['queue', 'blobs'],
        'readwrite',
        (transaction, finish) => {
          const queue = transaction.objectStore('queue')
          const read = queue.get(id) as IDBRequest<StagedUpload | undefined>
          read.onsuccess = () => {
            const record = read.result
            finish(record)
            if (!record) return
            queue.delete(id).onsuccess = () =>
              dropIfUnused(transaction, record.sha256, (gone) => {
                if (gone) dropped = record.sha256
              })
          }
        },
      )
      if (dropped) memoryBlobs.delete(dropped)
      if (removed) told()
      return removed
    },
    async put(record) {
      await transact('queue', 'readwrite', (store) => store.put(record))
      told()
    },
    async blob(sha256) {
      const memory = memoryBlobs.get(sha256)
      if (memory) return memory
      return transact(
        'blobs',
        'readonly',
        (store) => store.get(sha256) as IDBRequest<Blob | undefined>,
      )
    },
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

let queue: UploadQueue | null = null

/** The queue of this browser; in memory where IndexedDB is missing. */
export function uploadQueue(): UploadQueue {
  queue ??= typeof indexedDB === 'undefined' ? memoryUploadQueue() : indexedDbUploadQueue()
  return queue
}

/** For tests: another queue, or a fresh one in memory. */
export function setUploadQueue(next: UploadQueue | null): void {
  queue = next
}
