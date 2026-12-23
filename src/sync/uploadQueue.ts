import type { KeptBothVersion, ReservationDocument } from '@/api'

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
  /**
   * `replace`: a new version of the file at `path` (`docs/offline-resources.md` section 14), of
   * the version `base` the user replaced; it takes no `documents`.
   */
  mode: 'create' | 'replace'
  base?: { sha256: string }
  /** A replace: the id of the file it replaces, which shows the new version until it is there. */
  replaces?: string
  /** The pages a link to the file was inserted into. */
  documents: ReservationDocument[]
  /**
   * Other pages with a link to the file whose session got a new actor since (an epoch rebase). Once
   * the server answered with another name, only pages last edited before that are added, as a later
   * link can mean the other file. They do not go with the file: it neither waits for them nor is it
   * refused when they are gone. The server hears of them once the file is done, if it got another
   * name (`renamedItems.ts`).
   */
  linked?: ReservationDocument[]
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
  /** When this browser heard that the file gets another name than asked; missing in older records. */
  namedAt?: number
  /** Bytes the server has. */
  received?: number
  /** Uploads the server refused for a wrong sha256, in a row. */
  hashFailures?: number
  /** The user closed the notice of its rejection; the file stays until they act. */
  dismissed?: boolean
  /**
   * A replace that found another version on the server (`keptBoth`: that version stayed, this
   * one went next to it) or a deleted file (`recreated`: this version brought it back).
   */
  keptBoth?: KeptBothVersion
  recreated?: boolean
  /**
   * A finished replace whose outcome the user should hear of: the record stays `done` (with its
   * bytes, for "Use mine in the pages") until the user acts on the notice or closes it.
   */
  notice?: 'kept-both' | 'recreated'
  /**
   * A replace for "Use mine in the pages": once it is there, the copy the earlier replace left
   * next to it goes (a conditional delete of this id and sha256).
   */
  /**
   * The copy an earlier replace left, deleted once this version is there ("Use mine in the
   * pages"), with the pages that linked to it when the user chose so, when known.
   */
  thenDelete?: { id: string; path: string; sha256: string; backlinks?: string[] }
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
  /** When it was cancelled; a tombstone the server never takes is dropped after a while. */
  cancelledAt?: number
  /** Answers that refused the cancel (`403`); outages do not count. */
  cancelFailures?: number
  createdAt: number
  updatedAt: number
}

export interface UploadOwner {
  /** The API base URL. */
  server: string
  /** `accountKey()`: empty on a server without login. */
  account: string
}

/**
 * A record that a staged copy replaces, in the same transaction: removed, or turned into
 * `tombstone` (a cancel that still has to reach the server). Its bytes are the copy's.
 */
export interface Retired {
  reservationId: string
  tombstone?: Partial<StagedUpload>
}

/** The record a staged copy should replace was cancelled or removed meanwhile: nothing changed. */
export class RetiredGoneError extends Error {
  constructor(reservationId: string) {
    super(`The upload ${reservationId} was given up meanwhile.`)
    this.name = 'RetiredGoneError'
  }
}

export interface StageOptions {
  /** Whether bytes the browser refuses may stay in this tab's memory (not offline). */
  allowMemory?: boolean
  retire?: Retired
}

/** A change of a record: fields to set, or a function of the current record (null: none). */
export type RecordChange =
  Partial<StagedUpload> | ((record: StagedUpload) => Partial<StagedUpload> | null)

export interface UploadQueue {
  all(): Promise<StagedUpload[]>
  get(reservationId: string): Promise<StagedUpload | undefined>
  /**
   * Adds a record with its bytes, both in one transaction, and retires the record it replaces
   * (`retire`). `memory` when the browser refused to store the bytes: the record then names this
   * tab (`memoryTab`), the only one that has them. Without `allowMemory` (offline, default true)
   * that rejects instead, and nothing changes.
   */
  stage(record: StagedUpload, blob: Blob, options?: StageOptions): Promise<'stored' | 'memory'>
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
/** Without `navigator.locks`: how often a tab with bytes in memory says it is open. */
const TAB_BEAT_MS = 10_000
/**
 * Without `navigator.locks`: a tab that has not said so for this long is closed. Background tabs
 * run their timers about once a minute, so this is well above that.
 */
const TAB_SILENT_MS = 3 * 60_000
let tabLockHeld = false

/**
 * Holds the lock of this tab while it lives, so other tabs can tell it is open (`tabAlive`).
 * Browsers without `navigator.locks` get a timestamp in `localStorage` instead, renewed while the
 * tab is open.
 */
export function holdTabLock(): void {
  if (tabLockHeld || typeof navigator === 'undefined') return
  tabLockHeld = true
  if (!navigator.locks) {
    beatTab()
    return
  }
  void navigator.locks
    .request(`${TAB_LOCK_PREFIX}${TAB_ID}`, () => new Promise<void>(() => undefined))
    .catch((error: unknown) => {
      tabLockHeld = false
      console.warn('mkdocseditor: could not hold the lock of this tab', error)
    })
}

function beatTab(): void {
  const key = `${TAB_LOCK_PREFIX}${TAB_ID}`
  const beat = () => {
    try {
      localStorage.setItem(key, String(Date.now()))
    } catch (error) {
      console.warn('mkdocseditor: could not tell other tabs that this one is open', error)
    }
  }
  beat()
  setInterval(beat, TAB_BEAT_MS)
  globalThis.addEventListener?.('pagehide', () => {
    try {
      localStorage.removeItem(key)
    } catch (error) {
      console.warn('mkdocseditor: could not tell other tabs that this one closed', error)
    }
  })
}

/**
 * Whether the tab `tabId` is still open: by its lock, or without `navigator.locks` by how recently
 * it said so. A tab that cannot be heard of counts as closed, so its files do not wait forever.
 */
export async function tabAlive(tabId: string): Promise<boolean> {
  if (tabId === TAB_ID) return true
  if (typeof navigator !== 'undefined' && navigator.locks) {
    const { held = [] } = await navigator.locks.query()
    return held.some((lock) => lock.name === `${TAB_LOCK_PREFIX}${tabId}`)
  }
  try {
    const beat = Number(localStorage.getItem(`${TAB_LOCK_PREFIX}${tabId}`) ?? 0)
    return Date.now() - beat < TAB_SILENT_MS
  } catch (error) {
    console.warn('mkdocseditor: cannot tell whether another tab is open', error)
    return false
  }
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
    stage: async (record, blob, options = {}) => {
      const retired = options.retire && records.get(options.retire.reservationId)
      if (options.retire && (!retired || retired.state === 'cancelled'))
        throw new RetiredGoneError(options.retire.reservationId)
      blobs.set(record.sha256, blob)
      records.set(record.reservationId, structuredClone({ ...record, memoryTab: TAB_ID }))
      if (retired && options.retire!.tombstone)
        records.set(retired.reservationId, applyChange(retired, options.retire!.tombstone)!)
      else if (retired) records.delete(retired.reservationId)
      if (retired) dropUnused(retired.sha256)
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

const outdatedListeners = new Set<() => void>()

/**
 * Hears when a newer version of the app (in another tab) upgraded the queue's database: this
 * tab cannot use it until it is reloaded. Returns the unsubscribe function.
 */
export function onQueueOutdated(listener: () => void): () => void {
  outdatedListeners.add(listener)
  return () => outdatedListeners.delete(listener)
}

/** The queue in IndexedDB; exported for tests. */
export function indexedDbUploadQueue(): UploadQueue {
  const { transact, transactAll } = idbDatabase(
    DB_NAME,
    3,
    (database, oldVersion, upgrade) => {
      if (oldVersion < 1) {
        database.createObjectStore('queue', { keyPath: 'reservationId' })
        database.createObjectStore('blobs')
      }
      // version 2: which records use the bytes of a hash, inside a transaction
      const queue = upgrade.objectStore('queue')
      if (!queue.indexNames.contains('sha256')) queue.createIndex('sha256', 'sha256')
      // version 3: no change of the stores. Records may be replaces now (`mode`, `base`, notices),
      // which tabs of older versions would register without their base, or drop with their
      // notice: the upgrade closes their connections, and they ask to be reloaded.
    },
    undefined,
    () => outdatedListeners.forEach((listener) => listener()),
  )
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
    async stage(record, blob, { allowMemory = true, retire } = {}) {
      /** In the transaction of the staging: the replaced record goes, or becomes a tombstone. */
      let gone = false
      const retireIn = (transaction: IDBTransaction) => {
        if (!retire) return
        const queue = transaction.objectStore('queue')
        const read = queue.get(retire.reservationId) as IDBRequest<StagedUpload | undefined>
        read.onsuccess = () => {
          const old = read.result
          // given up meanwhile: the copy must not bring it back
          if (!old || old.state === 'cancelled') {
            gone = true
            transaction.abort()
            return
          }
          if (retire.tombstone) queue.put(applyChange(old, retire.tombstone)!)
          else queue.delete(old.reservationId)
        }
      }
      try {
        await transactAll<void>(['queue', 'blobs'], 'readwrite', (transaction, finish) => {
          transaction.objectStore('blobs').put(blob, record.sha256)
          transaction.objectStore('queue').put(record)
          retireIn(transaction)
          finish()
        })
        told()
        return 'stored'
      } catch (error) {
        if (gone) throw new RetiredGoneError(retire!.reservationId)
        if (!allowMemory) throw error
        console.warn('mkdocseditor: the browser did not store a file, it stays in memory', error)
      }
      try {
        await transactAll<void>(['queue', 'blobs'], 'readwrite', (transaction, finish) => {
          transaction.objectStore('queue').put({ ...record, memoryTab: TAB_ID })
          retireIn(transaction)
          finish()
        })
      } catch (error) {
        if (gone) throw new RetiredGoneError(retire!.reservationId)
        throw error
      }
      memoryBlobs.set(record.sha256, blob)
      holdTabLock()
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

let persistAsked = false

/** Asked once: the browser may then keep the files and new pages when it runs short of space. */
export function askForPersistence(): void {
  if (persistAsked) return
  persistAsked = true
  void navigator.storage?.persist?.().catch((error: unknown) => {
    console.warn('mkdocseditor: no persistent storage', error)
  })
}
