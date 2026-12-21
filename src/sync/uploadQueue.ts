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
   * after a change that needs a new registration.
   */
  state: 'staged' | 'registered' | 'uploading' | 'done' | 'rejected'
  reason?: string
  message?: string
  /** From the server's answer; final until a move changes them. */
  finalPath?: string
  finalId?: string
  /** Bytes the server has. */
  received?: number
  /** Uploads the server refused for a wrong sha256, in a row. */
  hashFailures?: number
  createdAt: number
  updatedAt: number
}

export interface UploadOwner {
  /** The API base URL. */
  server: string
  /** `accountKey()`: empty on a server without login. */
  account: string
}

export interface UploadQueue {
  all(): Promise<StagedUpload[]>
  get(reservationId: string): Promise<StagedUpload | undefined>
  put(record: StagedUpload): Promise<void>
  delete(reservationId: string): Promise<void>
  /**
   * Keeps the bytes of a file. `memory` when the browser refused to store them: they are lost if
   * the tab closes before the upload is done.
   */
  putBlob(sha256: string, blob: Blob): Promise<'stored' | 'memory'>
  blob(sha256: string): Promise<Blob | undefined>
  /** Drops the bytes once no record needs them any more. */
  dropBlobIfUnused(sha256: string): Promise<void>
  /** Called when this or another tab changed the queue. Returns the unsubscribe function. */
  onChange(listener: () => void): () => void
}

export function sameOwner(a: UploadOwner, b: UploadOwner): boolean {
  return a.server === b.server && a.account === b.account
}

const DB_NAME = 'mkdocseditor-uploads'
const CHANNEL = 'mkdocseditor-uploads'

/** The queue in memory, for browsers without IndexedDB (private mode) and for tests. */
export function memoryUploadQueue(): UploadQueue {
  const records = new Map<string, StagedUpload>()
  const blobs = new Map<string, Blob>()
  const listeners = new Set<() => void>()
  const changed = () => listeners.forEach((listener) => listener())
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
    delete: async (id) => {
      records.delete(id)
      changed()
    },
    putBlob: async (sha256, blob) => {
      blobs.set(sha256, blob)
      return 'memory'
    },
    blob: async (sha256) => blobs.get(sha256),
    dropBlobIfUnused: async (sha256) => {
      if (![...records.values()].some((r) => r.sha256 === sha256)) blobs.delete(sha256)
    },
    onChange: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

function indexedDbUploadQueue(): UploadQueue {
  const transact = idbDatabase(DB_NAME, 1, (database) => {
    database.createObjectStore('queue', { keyPath: 'reservationId' })
    database.createObjectStore('blobs')
  })
  // bytes the browser refused to store (quota), kept while the tab is open
  const memoryBlobs = new Map<string, Blob>()
  const listeners = new Set<() => void>()
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL)
  const changed = () => listeners.forEach((listener) => listener())
  if (channel) channel.onmessage = changed
  const told = () => {
    changed()
    channel?.postMessage('changed')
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
    async put(record) {
      await transact('queue', 'readwrite', (store) => store.put(record))
      told()
    },
    async delete(id) {
      await transact('queue', 'readwrite', (store) => store.delete(id))
      told()
    },
    async putBlob(sha256, blob) {
      try {
        await transact('blobs', 'readwrite', (store) => store.put(blob, sha256))
        memoryBlobs.delete(sha256)
        return 'stored'
      } catch (error) {
        console.warn('mkdocseditor: the browser did not store a file, it stays in memory', error)
        memoryBlobs.set(sha256, blob)
        return 'memory'
      }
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
    async dropBlobIfUnused(sha256) {
      const records = await this.all()
      if (records.some((r) => r.sha256 === sha256)) return
      memoryBlobs.delete(sha256)
      await transact('blobs', 'readwrite', (store) => store.delete(sha256))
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
