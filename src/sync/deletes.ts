/**
 * Files deleted while the server could not be reached (`docs/offline-resources.md` of the backend,
 * section 14): each delete waits here with the version the user saw (its sha256) and the pages
 * that linked to it then. Back online, the links are checked again, and the file is deleted only
 * while it still has that version (`If-Match`). A file someone changed meanwhile, or one more
 * pages link to now, stays, with a notice that can delete it anyway.
 *
 * A database of its own, `mkdocseditor-deletes`, so the upload queue needs no upgrade.
 */
import { ApiError, useApi } from '@/api'
import { getConfig } from '@/config'

import { accountKey } from './account'
import { idbDatabase } from './idb'
import { sameOwner } from './uploadQueue'
import type { UploadOwner } from './uploadQueue'

export interface QueuedDelete {
  /** Made here; the key of the record. */
  key: string
  resourceId: string
  path: string
  /** The version the user saw. */
  sha256: string
  /** The size and modification time of that version, for the notice; when known. */
  size?: number
  modtime?: string
  /**
   * The pages that linked to the file when the user confirmed, by id. Null when they could not be
   * checked then (offline): any page linking to it at the first look keeps it, with a notice.
   */
  backlinks: string[] | null
  /**
   * The pages linking to it at the first look count as confirmed: for the deletes of own copies
   * ("Use mine in the pages", "Discard mine", "Delete it again"), whose links the user's choice
   * covers.
   */
  confirmFirstLook?: boolean
  owner: UploadOwner
  /**
   * `queued` until it went; `conflict` when the file stayed, with `conflict` saying why; `error`
   * when the server refused the delete otherwise (`message`): the file stays, with a notice.
   */
  state: 'queued' | 'conflict' | 'error'
  message?: string
  /** `changed`: the file has another version now (`currentSha256`); `linked`: more pages link to it. */
  conflict?: 'changed' | 'linked'
  /** The version there now; absent when the server did not say and it could not be read. */
  currentSha256?: string
  /** The pages that link to it now and did not then, for the notice. */
  newBacklinks?: { id: string; path: string }[]
  createdAt: number
  updatedAt: number
}

export interface DeleteQueue {
  all(): Promise<QueuedDelete[]>
  put(record: QueuedDelete): Promise<void>
  remove(key: string): Promise<void>
  onChange(listener: (remote: boolean) => void): () => void
}

export function memoryDeleteQueue(): DeleteQueue {
  const records = new Map<string, QueuedDelete>()
  const listeners = new Set<(remote: boolean) => void>()
  const changed = () => listeners.forEach((listener) => listener(false))
  return {
    all: async () => [...records.values()].map((r) => structuredClone(r)),
    put: async (record) => {
      records.set(record.key, structuredClone(record))
      changed()
    },
    remove: async (key) => {
      if (records.delete(key)) changed()
    },
    onChange: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

const DB_NAME = 'mkdocseditor-deletes'
const STORE = 'queue'

function indexedDbDeleteQueue(): DeleteQueue {
  const { transact } = idbDatabase(DB_NAME, 1, (database) => {
    database.createObjectStore(STORE, { keyPath: 'key' })
  })
  const listeners = new Set<(remote: boolean) => void>()
  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(DB_NAME)
  if (channel) channel.onmessage = () => listeners.forEach((listener) => listener(true))
  const told = () => {
    listeners.forEach((listener) => listener(false))
    channel?.postMessage('changed')
  }
  return {
    all: () => transact(STORE, 'readonly', (store) => store.getAll() as IDBRequest<QueuedDelete[]>),
    async put(record) {
      await transact(STORE, 'readwrite', (store) => store.put(record))
      told()
    },
    async remove(key) {
      await transact(STORE, 'readwrite', (store) => store.delete(key))
      told()
    },
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

let queue: DeleteQueue | null = null

export function deleteQueue(): DeleteQueue {
  queue ??= typeof indexedDB === 'undefined' ? memoryDeleteQueue() : indexedDbDeleteQueue()
  return queue
}

/** For tests: another queue, or a fresh one in memory. */
export function setDeleteQueue(next: DeleteQueue | null): void {
  queue = next
}

function currentOwner(): UploadOwner {
  return { server: getConfig().backendUrl, account: accountKey() }
}

/** The deletes of the current account on this server. */
export async function ownDeletes(): Promise<QueuedDelete[]> {
  const owner = currentOwner()
  return (await deleteQueue().all()).filter((r) => sameOwner(r.owner, owner))
}

/** Queues the delete of a file, with the version the user saw and the pages linking to it then. */
export async function queueDelete(
  file: Pick<
    QueuedDelete,
    'resourceId' | 'path' | 'sha256' | 'backlinks' | 'size' | 'modtime' | 'confirmFirstLook'
  >,
): Promise<QueuedDelete> {
  // a file whose delete is queued already: that one goes. One that stayed (a notice) is replaced:
  // the user deleted it again, with what the file is now
  const earlier = (await ownDeletes()).filter((r) => r.resourceId === file.resourceId)
  const queued = earlier.find((r) => r.state === 'queued')
  if (queued) return queued
  for (const stayed of earlier) await deleteQueue().remove(stayed.key)
  const now = Date.now()
  const record: QueuedDelete = {
    ...file,
    key: crypto.randomUUID(),
    owner: currentOwner(),
    state: 'queued',
    createdAt: now,
    updatedAt: now,
  }
  await deleteQueue().put(record)
  return record
}

/** How often one run follows a file that moved. */
const MAX_MOVES = 3

/** What became of one delete. */
export type Outcome = 'deleted' | 'gone' | 'conflict' | 'offline' | 'error' | 'failed'

/** The pages that link to a file now, by id with their path; null when the file is gone. */
async function backlinksOf(resourceId: string): Promise<Map<string, string> | null> {
  try {
    const links = await useApi().getBacklinks('resource', resourceId)
    return new Map(links.map((l) => [l.source.id, l.source.path]))
  } catch (error) {
    if (error instanceof ApiError && error.isGone) return null
    throw error
  }
}

/** The sha256 of the version a file has now, read from the server; undefined when it cannot be. */
async function currentHashOf(resourceId: string): Promise<string | undefined> {
  try {
    const bytes = await useApi().getResourceContent(resourceId)
    const digest = await crypto.subtle.digest('SHA-256', await bytes.arrayBuffer())
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  } catch (error) {
    console.warn('mkdocseditor: could not read the current version of a file', error)
    return undefined
  }
}

/**
 * Sends one delete: first the links (more pages than the user confirmed keep the file), then the
 * delete with the version the user saw (`If-Match`). A file that was moved meanwhile is still the
 * one the user deleted: the delete follows it to its new id, with the same checks.
 */
async function sendOne(queued: QueuedDelete, moves = 0): Promise<Outcome> {
  let record = queued
  const id = record.resourceId
  try {
    const now = await backlinksOf(id)
    let confirmed = record.backlinks
    if (record.confirmFirstLook) {
      // the deletes of own copies: the pages of the first look are covered by the user's choice
      confirmed = [...(confirmed ?? []), ...(now ? now.keys() : [])]
      record = { ...record, backlinks: confirmed, confirmFirstLook: undefined }
      await deleteQueue().put({ ...record, updatedAt: Date.now() })
    }
    // never checked (deleted offline): every page linking to it now is one the user did not see
    confirmed ??= []
    const added = now ? [...now].filter(([page]) => !confirmed.includes(page)) : []
    if (added.length > 0) {
      await deleteQueue().put({
        ...record,
        backlinks: confirmed,
        state: 'conflict',
        conflict: 'linked',
        newBacklinks: added.map(([page, path]) => ({ id: page, path })),
        updatedAt: Date.now(),
      })
      return 'conflict'
    }
    await useApi().deleteResource(id, record.sha256)
    await deleteQueue().remove(record.key)
    return 'deleted'
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    if (error.isNetworkError) return 'offline'
    if (error.status === 412) {
      const told = typeof error.details.sha256 === 'string' ? error.details.sha256 : ''
      const current = told || (await currentHashOf(id))
      await deleteQueue().put({
        ...record,
        state: 'conflict',
        conflict: 'changed',
        currentSha256: current,
        updatedAt: Date.now(),
      })
      return 'conflict'
    }
    const moved = error.movedTo
    if (moved && moves < MAX_MOVES) {
      const followed = { ...record, resourceId: moved.id, path: moved.path, updatedAt: Date.now() }
      await deleteQueue().put(followed)
      return sendOne(followed, moves + 1)
    }
    if (error.isGone) {
      // gone already: nothing left to delete
      await deleteQueue().remove(record.key)
      return 'gone'
    }
    // a server that is busy, restarts or wants a new sign-in: tried again later, as offline. A 404
    // that is not about the file comes from a proxy while the server restarts.
    if (error.status >= 500 || [401, 404, 408, 429].includes(error.status)) {
      console.warn('mkdocseditor: the server could not take a delete now', error)
      return 'failed'
    }
    // refused for good (no right to, a broken request): the file stays, with a notice to try
    // again or keep it; the other deletes go on
    console.warn('mkdocseditor: the server refused a delete', error)
    await deleteQueue().put({
      ...record,
      state: 'error',
      message: error.message,
      updatedAt: Date.now(),
    })
    return 'error'
  }
}

/** What a run did: files deleted (to load the tree again), and whether the server was reachable. */
export interface DeleteRun {
  deleted: number
  outcome: 'finished' | 'offline' | 'failed' | 'busy'
}

const RUNNER_LOCK = 'mkdocseditor-delete-runner'

/**
 * Sends the queued deletes of the current account, oldest first. Runs in one tab at a time
 * (`navigator.locks`): `busy` when another tab runs it.
 */
export async function runDeletes(): Promise<DeleteRun> {
  const run = async (): Promise<DeleteRun> => {
    let deleted = 0
    const queued = (await ownDeletes())
      .filter((r) => r.state === 'queued')
      .sort((a, b) => a.createdAt - b.createdAt)
    for (const queuedRecord of queued) {
      // another tab may have sent or dropped it meanwhile
      const record = (await ownDeletes()).find((r) => r.key === queuedRecord.key)
      if (record?.state !== 'queued') continue
      try {
        const outcome = await sendOne(record)
        if (outcome === 'offline') return { deleted, outcome: 'offline' }
        if (outcome === 'failed') return { deleted, outcome: 'failed' }
        if (outcome === 'deleted' || outcome === 'gone') deleted++
      } catch (error) {
        console.warn('mkdocseditor: a delete could not be sent', error)
        return { deleted, outcome: 'failed' }
      }
    }
    return { deleted, outcome: 'finished' }
  }
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!locks) return run()
  const outcome = await locks.request(RUNNER_LOCK, { ifAvailable: true }, async (lock) =>
    lock ? run() : null,
  )
  return outcome ?? { deleted: 0, outcome: 'busy' }
}

/** Resolves once no tab runs the deletes any more; at once without `navigator.locks`. */
export async function deleteRunnerFree(): Promise<void> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!locks) return
  await locks.request(RUNNER_LOCK, async () => undefined)
}

/** Why "Delete anyway" could not go: the server did not say which version the file has now. */
export class UnknownVersionError extends Error {
  constructor(name: string) {
    super(
      `The server did not say which version “${name}” has now, and it could not be read. Open the file, then try again.`,
    )
  }
}

/**
 * "Delete anyway" for a delete that stayed: it is queued again with the version there now and the
 * pages of the notice as confirmed, for the runner (`runDeletes`), which looks at the links again:
 * pages that link to it since the notice keep it, with a new notice; so does a version that
 * changed again meanwhile. `missing` when the delete is gone (sent or dropped in another tab).
 */
export async function deleteAnyway(key: string): Promise<'queued' | 'missing'> {
  const record = (await ownDeletes()).find((r) => r.key === key)
  if (!record) return 'missing'
  // queued already (a second click, or a retry after an error): the runner sends it
  if (record.state === 'queued') return 'queued'
  if (record.state === 'error') return retryDelete(key)
  let sha256 = record.sha256
  if (record.conflict === 'changed') {
    const current = record.currentSha256 || (await currentHashOf(record.resourceId))
    if (!current) throw new UnknownVersionError(record.path.split('/').pop() ?? record.path)
    sha256 = current
  }
  await deleteQueue().put({
    ...record,
    state: 'queued',
    sha256,
    backlinks: [...(record.backlinks ?? []), ...(record.newBacklinks ?? []).map((p) => p.id)],
    conflict: undefined,
    currentSha256: undefined,
    newBacklinks: undefined,
    updatedAt: Date.now(),
  })
  return 'queued'
}

/** "Try again" for a delete the server refused: it is queued again as it was. */
export async function retryDelete(key: string): Promise<'queued' | 'missing'> {
  const record = (await ownDeletes()).find((r) => r.key === key)
  if (!record) return 'missing'
  if (record.state === 'error')
    await deleteQueue().put({
      ...record,
      state: 'queued',
      message: undefined,
      updatedAt: Date.now(),
    })
  return 'queued'
}

/** Keeps the file: the delete is given up. */
export async function dropDelete(key: string): Promise<void> {
  await deleteQueue().remove(key)
}
