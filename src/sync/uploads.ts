/**
 * Uploads through reservations (`docs/offline-resources.md` of the backend, sections 4, 5, 10 and
 * 20): files are staged in this browser first, online too; then registered at
 * `POST /reservations/` (the gate, before every connect of a document) and sent in chunks.
 */
import { ApiError, useApi } from '@/api'
import type { ReservationDocument, ReservationResult, ResourceModel } from '@/api'
import { getConfig } from '@/config'

import { accountKey } from './account'
import { sameOwner, uploadQueue } from './uploadQueue'
import type { StagedUpload, UploadOwner } from './uploadQueue'

/** Items per `POST /reservations/`. */
const REGISTER_BATCH = 100
/** Bytes per `PUT`; the server takes at most 8 MiB per request. */
export const CHUNK_BYTES = 4 * 1024 * 1024
/** How long a connect waits for the registration before it goes on without. */
export const GATE_TIMEOUT_MS = 10_000
/** How long a registration may take before it counts as failed: a stalled one blocks the next. */
const REGISTER_TIMEOUT_MS = 30_000
/** Wrong sha256 answers in a row before a file counts as rejected. */
const MAX_HASH_FAILURES = 3
/** Registrations of one file in one run of the runner, after the server forgot it. */
const MAX_REREGISTRATIONS = 3

/** Who the uploads of now belong to: this server and the signed-in account. */
export function currentOwner(): UploadOwner {
  return { server: getConfig().backendUrl, account: accountKey() }
}

const ownerKey = (owner: UploadOwner) => `${owner.server} ${owner.account}`

/** Lowercase hex sha256 of the bytes. */
export async function sha256Hex(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** A short name of this browser for others ("Firefox on Linux"), at most 64 characters. */
export function deviceLabel(
  agent = typeof navigator === 'undefined' ? '' : navigator.userAgent,
): string {
  const browser = (
    [
      [/Edg\//, 'Edge'],
      [/Firefox\//, 'Firefox'],
      [/Chrome\//, 'Chrome'],
      [/Safari\//, 'Safari'],
    ] as const
  ).find(([pattern]) => pattern.test(agent))?.[1]
  const system = (
    [
      [/Android/, 'Android'],
      [/iPhone|iPad/, 'iOS'],
      [/Mac OS X|Macintosh/, 'macOS'],
      [/Windows/, 'Windows'],
      [/Linux/, 'Linux'],
    ] as const
  ).find(([pattern]) => pattern.test(agent))?.[1]
  const label = [browser ?? 'Browser', system].filter(Boolean).join(' on ')
  return label.slice(0, 64)
}

/** Events of the uploads, for the stores: a file is done, or the queue changed. */
export interface UploadListeners {
  /** The server has the file: `resource` when it is in the tree. */
  done(record: StagedUpload, resource: ResourceModel | null): void
}

const listeners = new Set<UploadListeners>()

export function onUploads(listener: UploadListeners): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

let persistAsked = false

export interface StageOptions {
  reservationId: string
  blob: Blob
  path: string
  mimeType: string
  documents?: ReservationDocument[]
}

/**
 * Stages a file: its bytes and its record go into the queue. Resolves with the record and whether
 * the browser stored the bytes (`memory`: lost if the tab closes before the upload is done).
 */
export async function stageFile(
  options: StageOptions,
): Promise<{ record: StagedUpload; kept: 'stored' | 'memory' }> {
  const queue = uploadQueue()
  if (!persistAsked) {
    persistAsked = true
    // asked once: the browser may then keep the files when it runs short of space
    void navigator.storage?.persist?.().catch((error: unknown) => {
      console.warn('mkdocseditor: no persistent storage', error)
    })
  }
  const sha256 = await sha256Hex(options.blob)
  const kept = await queue.putBlob(sha256, options.blob)
  const now = Date.now()
  const record: StagedUpload = {
    reservationId: options.reservationId,
    type: 'resource',
    path: options.path,
    sha256,
    size: options.blob.size,
    mimeType: options.mimeType,
    mode: 'create',
    documents: options.documents ?? [],
    owner: currentOwner(),
    state: 'staged',
    createdAt: now,
    updatedAt: now,
  }
  await queue.put(record)
  // new staging: the gate asks the server again
  gateBypass.clear()
  return { record, kept }
}

/** The records of the current account on this server that are not done. */
export async function ownUploads(): Promise<StagedUpload[]> {
  const owner = currentOwner()
  return (await uploadQueue().all()).filter((r) => sameOwner(r.owner, owner) && r.state !== 'done')
}

async function update(record: StagedUpload, change: Partial<StagedUpload>): Promise<StagedUpload> {
  const next = { ...record, ...change, updatedAt: Date.now() }
  await uploadQueue().put(next)
  return next
}

/** The server has the file: the record and its bytes go, after the stores took them. */
async function finish(record: StagedUpload, resource: ResourceModel | null): Promise<void> {
  const done = await update(record, {
    state: 'done',
    ...(resource ? { finalId: resource.id, finalPath: resource.path ?? record.finalPath } : {}),
  })
  for (const listener of listeners) listener.done(done, resource)
  const queue = uploadQueue()
  await queue.delete(record.reservationId)
  await queue.dropBlobIfUnused(record.sha256)
}

async function apply(record: StagedUpload, result: ReservationResult): Promise<void> {
  const final = {
    ...(result.path ? { finalPath: result.path } : {}),
    ...(result.id ? { finalId: result.id } : {}),
  }
  if (result.state === 'done') {
    await finish({ ...record, ...final }, result.resource ?? null)
  } else if (result.state === 'registered') {
    await update(record, {
      ...final,
      state: 'registered',
      received: result.received ?? 0,
      reason: undefined,
      message: undefined,
    })
  } else {
    await update(record, {
      ...final,
      state: 'rejected',
      reason: result.reason ?? 'rejected',
      message: result.message,
    })
  }
}

/** Registrations running now, per owner: whoever comes first runs it, the others wait for it. */
const registering = new Map<string, Promise<void>>()

/**
 * Registers every staged file of the current owner (`POST /reservations/`, at most 100 per call)
 * and stores the answers. Rejects when the server could not be asked.
 */
export function registerStaged(): Promise<void> {
  const owner = currentOwner()
  const key = ownerKey(owner)
  let running = registering.get(key)
  if (!running) {
    running = (async () => {
      const staged = (await ownUploads()).filter((r) => r.state === 'staged')
      for (let i = 0; i < staged.length; i += REGISTER_BATCH) {
        const batch = staged.slice(i, i + REGISTER_BATCH)
        const results = await useApi().registerReservations(
          batch.map((r) => ({
            reservationId: r.reservationId,
            type: r.type,
            path: r.path,
            sha256: r.sha256,
            size: r.size,
            mimeType: r.mimeType,
            mode: r.mode,
            ...(r.documents.length > 0 ? { documents: r.documents } : {}),
          })),
          deviceLabel(),
          AbortSignal.timeout(REGISTER_TIMEOUT_MS),
        )
        for (const [index, record] of batch.entries()) {
          const result = results[index]
          if (result?.reservationId === record.reservationId) await apply(record, result)
        }
      }
      gateBypass.delete(key)
    })().finally(() => registering.delete(key))
    registering.set(key, running)
  }
  return running
}

/**
 * Owners whose last registration failed or took too long: their connects do not wait any more
 * until a registration succeeds, the network or the account changes, or a file is staged.
 */
const gateBypass = new Set<string>()

/** The network came back, or another account signed in: the gate asks the server again. */
export function reopenGate(): void {
  gateBypass.clear()
}

if (typeof window !== 'undefined') window.addEventListener('online', reopenGate)

/**
 * Awaited before every connect of a document (`docs/offline-resources.md` section 10): the staged
 * files are registered first, so that the server knows them before their links arrive. Opens at
 * once without staged files, after the answer, after `GATE_TIMEOUT_MS` or after an error.
 */
export async function uploadGate(timeoutMs = GATE_TIMEOUT_MS): Promise<void> {
  const owner = currentOwner()
  const key = ownerKey(owner)
  if (gateBypass.has(key)) return
  let staged: StagedUpload[]
  try {
    staged = (await ownUploads()).filter((r) => r.state === 'staged')
  } catch (error) {
    console.warn('mkdocseditor: could not read the upload queue', error)
    return
  }
  if (staged.length === 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'late'>(
    (resolve) => (timer = setTimeout(() => resolve('late'), timeoutMs)),
  )
  try {
    const outcome = await Promise.race([registerStaged().then(() => 'done' as const), late])
    if (outcome === 'late') gateBypass.add(key)
  } catch (error) {
    gateBypass.add(key)
    console.warn('mkdocseditor: registering the new files failed', error)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * A page's session has a new actor (after an epoch rebase): the files linked from it are
 * registered again with that actor, so the server can still tell the links it inserted.
 */
export async function pageActorChanged(
  documentId: string,
  actorId: string,
  epoch: string,
): Promise<void> {
  for (const record of await ownUploads()) {
    if (!record.documents.some((d) => d.id === documentId)) continue
    if (record.state === 'rejected') continue
    await update(record, {
      state: 'staged',
      documents: record.documents.map((d) => (d.id === documentId ? { ...d, actorId, epoch } : d)),
    })
  }
}

/** Why the runner stopped before everything was sent. */
export type RunOutcome = 'finished' | 'offline' | 'busy' | 'failed'

export interface RunOptions {
  /** Progress of the file being sent. */
  progress?(record: StagedUpload, sent: number): void
}

/** Images first, then the others, each oldest first. */
function sendOrder(a: StagedUpload, b: StagedUpload): number {
  const image = (r: StagedUpload) => (r.mimeType.startsWith('image/') ? 0 : 1)
  return image(a) - image(b) || a.createdAt - b.createdAt
}

/** Final answers of a `PUT`: the registration is rejected, only the user can act. */
const FINAL_CONFLICTS = ['parent-is-file', 'blocked', 'invalid-name']

/**
 * Sends the bytes of one registered file in chunks, resuming where the server is. Resolves with
 * `again` when it needs a new registration first.
 */
async function send(
  record: StagedUpload,
  options: RunOptions,
): Promise<'done' | 'again' | 'rejected'> {
  const blob = await uploadQueue().blob(record.sha256)
  if (!blob) {
    await update(record, {
      state: 'rejected',
      reason: 'lost',
      message: 'The file is not in this browser any more.',
    })
    return 'rejected'
  }
  let current = await update(record, { state: 'uploading' })
  let offset = current.received ?? 0
  for (;;) {
    const chunk = blob.slice(offset, Math.min(offset + CHUNK_BYTES, blob.size))
    try {
      const start = offset
      const answer = await useApi().putReservationContent(
        record.reservationId,
        chunk,
        start,
        blob.size,
        (loaded) => options.progress?.(current, start + loaded),
      )
      if (answer.kind === 'done') {
        await finish(current, answer.resource)
        return 'done'
      }
      offset = answer.received
      current = await update(current, { received: offset, hashFailures: 0 })
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      const reason = String(error.details.reason ?? '')
      if (error.status === 409 && reason === 'offset') {
        offset = Number(error.details.received ?? 0)
        current = await update(current, { received: offset })
        continue
      }
      if (error.status === 409 && FINAL_CONFLICTS.includes(reason)) {
        await update(current, { state: 'rejected', reason, message: error.message })
        return 'rejected'
      }
      if (
        error.status === 404 ||
        (error.status === 409 && ['size', 'state', 'changed'].includes(reason))
      ) {
        await update(current, { state: 'staged', received: 0 })
        return 'again'
      }
      if (error.status === 422) {
        const failures = (current.hashFailures ?? 0) + 1
        if (failures >= MAX_HASH_FAILURES) {
          await update(current, {
            state: 'rejected',
            reason: 'hash-mismatch',
            message: error.message,
          })
          return 'rejected'
        }
        offset = 0
        current = await update(current, { received: 0, hashFailures: failures })
        continue
      }
      if (error.status === 413) {
        await update(current, { state: 'rejected', reason: 'too-large', message: error.message })
        return 'rejected'
      }
      throw error
    }
  }
}

/**
 * Registers what is staged, then sends the registered files one at a time: images first, oldest
 * first. Runs in one tab at a time (`navigator.locks`); `busy` when another tab runs it.
 */
export async function runUploads(options: RunOptions = {}): Promise<RunOutcome> {
  const run = async (): Promise<RunOutcome> => {
    const registrations = new Map<string, number>()
    for (;;) {
      try {
        if ((await ownUploads()).some((r) => r.state === 'staged')) await registerStaged()
      } catch (error) {
        return outcomeOf(error)
      }
      const next = (await ownUploads())
        .filter((r) => r.state === 'registered' || r.state === 'uploading')
        .filter((r) => (registrations.get(r.reservationId) ?? 0) < MAX_REREGISTRATIONS)
        .sort(sendOrder)[0]
      if (!next) return 'finished'
      try {
        const result = await send(next, options)
        if (result === 'again')
          registrations.set(next.reservationId, (registrations.get(next.reservationId) ?? 0) + 1)
      } catch (error) {
        return outcomeOf(error)
      }
    }
  }
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!locks) return run()
  return locks.request('mkdocseditor-upload-runner', { ifAvailable: true }, async (lock) =>
    lock ? run() : ('busy' as const),
  )
}

function outcomeOf(error: unknown): RunOutcome {
  if (error instanceof ApiError && error.isNetworkError) return 'offline'
  console.warn('mkdocseditor: uploading stopped', error)
  return 'failed'
}

/** Try again: a rejected file is registered anew. */
export async function retryUpload(reservationId: string): Promise<void> {
  const record = await uploadQueue().get(reservationId)
  if (!record) return
  // the server keeps the other bytes of this reservation: they go first
  if (record.reason === 'changed') await useApi().cancelReservation(reservationId)
  await update(record, {
    state: 'staged',
    received: 0,
    hashFailures: 0,
    reason: undefined,
    message: undefined,
  })
  gateBypass.clear()
}

/** Gives a file up: the server drops its registration, the browser its bytes. */
export async function cancelUpload(reservationId: string): Promise<void> {
  const queue = uploadQueue()
  const record = await queue.get(reservationId)
  if (!record) return
  // a file staged again (a new actor) may be registered already
  if (record.state !== 'staged' || record.finalId) {
    try {
      await useApi().cancelReservation(reservationId)
    } catch (error) {
      // offline or unknown there: the registration expires on the server by itself
      if (!(error instanceof ApiError) || !(error.isNetworkError || error.status === 404))
        throw error
      console.warn('mkdocseditor: the server did not hear of the cancelled upload', error)
    }
  }
  await queue.delete(reservationId)
  await queue.dropBlobIfUnused(record.sha256)
}

/** The bytes of a staged file, for the preview, downloads and printing. */
export async function stagedBlob(record: Pick<StagedUpload, 'sha256'>): Promise<Blob | undefined> {
  return uploadQueue().blob(record.sha256)
}
