/**
 * Uploads through reservations (`docs/offline-resources.md` of the backend, sections 4, 5, 10 and
 * 20): files are staged in this browser first, online too; then registered at
 * `POST /reservations/` (the gate, before every connect of a document) and sent in chunks.
 */
import { ApiError, useApi } from '@/api'
import type { ReservationDocument, ReservationItem, ReservationResult, ResourceModel } from '@/api'
import { getConfig } from '@/config'

import { accountKey } from './account'
import { loadAutomerge } from './automerge'
import { queueDelete } from './deletes'
import {
  MAX_DOCUMENTS,
  dueItems,
  linksOf,
  noteRebased,
  rebasedSince,
  rememberRenamed,
  typedBefore,
  sendDue,
  unsentLinks,
} from './renamedItems'
import type { RebasedPage } from './renamedItems'
import { localCopies } from './localCopies'
import { isAsSent, ownPages, registerPages, stagedPages, waitsForPage } from './localPages'
import {
  RetiredGoneError,
  TAB_ID,
  askForPersistence,
  sameOwner,
  tabAlive,
  uploadQueue,
} from './uploadQueue'
import type { RecordChange, StagedUpload, UploadOwner } from './uploadQueue'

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
  /**
   * The server has the file: `resource` when it is in the tree, `blob` its bytes from here (gone
   * from the queue right after). `afterCancel`: it was cancelled while its last chunk was on its
   * way, and arrived all the same.
   */
  done(
    record: StagedUpload,
    resource: ResourceModel | null,
    blob: Blob | undefined,
    afterCancel: boolean,
  ): void
}

const listeners = new Set<UploadListeners>()

export function onUploads(listener: UploadListeners): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export interface StageOptions {
  reservationId: string
  blob: Blob
  path: string
  mimeType: string
  documents?: ReservationDocument[]
  /** A new version of the file `replaces` (its id) at `path`, of the version `base`. */
  replace?: { replaces: string; base: string; thenDelete?: StagedUpload['thenDelete'] }
  /**
   * Whether the bytes may stay in memory when the browser refuses to store them. Offline that
   * is no choice: the file could be lost before it is ever sent, so it is refused instead.
   */
  allowMemory?: boolean
}

/**
 * Stages a file: its bytes and its record go into the queue. Resolves with the record and whether
 * the browser stored the bytes (`memory`: lost if the tab closes before the upload is done).
 * Rejects for an empty file, which the server refuses.
 */
export async function stageFile(
  options: StageOptions,
): Promise<{ record: StagedUpload; kept: 'stored' | 'memory' }> {
  if (options.blob.size === 0) throw new RangeError('An empty file cannot be uploaded.')
  const queue = uploadQueue()
  askForPersistence()
  const sha256 = await sha256Hex(options.blob)
  const now = Date.now()
  const record: StagedUpload = {
    reservationId: options.reservationId,
    type: 'resource',
    path: options.path,
    sha256,
    size: options.blob.size,
    mimeType: options.mimeType,
    mode: options.replace ? 'replace' : 'create',
    ...(options.replace
      ? {
          base: { sha256: options.replace.base },
          replaces: options.replace.replaces,
          ...(options.replace.thenDelete ? { thenDelete: options.replace.thenDelete } : {}),
        }
      : {}),
    documents: options.replace ? [] : (options.documents ?? []),
    owner: currentOwner(),
    state: 'staged',
    createdAt: now,
    updatedAt: now,
  }
  const kept = await queue.stage(record, options.blob, { allowMemory: options.allowMemory ?? true })
  // new staging: the gate asks the server again
  gateBypass.clear()
  return { record: (await queue.get(record.reservationId)) ?? record, kept }
}

/** The records of the current account on this server that are under way. */
export async function ownUploads(): Promise<StagedUpload[]> {
  const owner = currentOwner()
  return (await uploadQueue().all()).filter(
    (r) => sameOwner(r.owner, owner) && r.state !== 'done' && r.state !== 'cancelled',
  )
}

/** Changes a record in one transaction; undefined when it is gone (cancelled meanwhile). */
function update(reservationId: string, change: RecordChange): Promise<StagedUpload | undefined> {
  return uploadQueue().patch(reservationId, change)
}

/**
 * Drops records the server finished whose removal was cut short (the tab closed). A finished
 * replace with a notice stays until the user acts on it; the copy a finished replace should delete
 * is queued first (at worst twice: the second delete finds it gone).
 */
export async function cleanUpUploads(): Promise<void> {
  const queue = uploadQueue()
  const owner = currentOwner()
  for (const record of await queue.all()) {
    // another account's records stay for that account: its notices and copy deletes are its own
    if (record.state !== 'done' || !sameOwner(record.owner, owner)) continue
    // which of its pages the server heard of is not known: once more does no harm
    if (isRenamed(record))
      rememberRenamed(
        renamedOf(record),
        [...record.documents, ...(record.linked ?? [])].map(documentOf),
      )
    if (record.thenDelete) {
      await queueCopyDelete(record)
      await queue.patch(record.reservationId, { thenDelete: undefined })
    }
    if (!record.notice) await queue.remove(record.reservationId)
  }
}

/**
 * Queues the delete of the copy an earlier replace left (`thenDelete`, "Use mine in the pages"):
 * only while it still has the version this browser made, with the pages that link to it now.
 */
function queueCopyDelete(record: StagedUpload): Promise<unknown> {
  const copy = record.thenDelete!
  // the pages the user saw linking to it, else those of the first look: the choice covers them
  return queueDelete({
    resourceId: copy.id,
    path: copy.path,
    sha256: copy.sha256,
    size: record.size,
    backlinks: copy.backlinks ?? null,
    confirmFirstLook: copy.backlinks === undefined || undefined,
  })
}

/** The finished replaces of the current account with a notice the user has not closed yet. */
export async function replaceNotices(): Promise<StagedUpload[]> {
  const owner = currentOwner()
  return (await uploadQueue().all()).filter(
    (r) => sameOwner(r.owner, owner) && r.state === 'done' && r.notice !== undefined,
  )
}

function documentOf({ id, actorId, path, destination }: ReservationDocument): ReservationDocument {
  return { id, actorId, path, destination }
}

/** The item of a record for `POST /reservations/`. */
function itemOf(r: StagedUpload): ReservationItem {
  return {
    reservationId: r.reservationId,
    type: r.type,
    path: r.path,
    sha256: r.sha256,
    size: r.size,
    mimeType: r.mimeType,
    mode: r.mode,
    ...(r.mode === 'replace' && r.base ? { base: r.base } : {}),
    ...(r.mode === 'create' && r.documents.length > 0
      ? {
          // records of older versions have more than the server reads
          documents: r.documents.map(documentOf),
        }
      : {}),
  }
}

/**
 * What became of a finished replace: the server answers a repeated registration with
 * `keptBoth` or `recreated` when the check at the last chunk found another version or no file.
 * Without an answer, a path other than the replaced one still tells that both were kept.
 */
async function replaceOutcome(
  record: StagedUpload,
  resource: ResourceModel | null,
): Promise<Pick<StagedUpload, 'keptBoth' | 'recreated' | 'notice'>> {
  let keptBoth = record.keptBoth
  let recreated = record.recreated
  try {
    const [result] = await useApi().registerReservations(
      [itemOf(record)],
      deviceLabel(),
      AbortSignal.timeout(REGISTER_TIMEOUT_MS),
    )
    if (result?.reservationId === record.reservationId && result.state === 'done') {
      keptBoth = result.keptBoth ?? keptBoth
      recreated = result.recreated ?? recreated
    }
  } catch (error) {
    console.warn('mkdocseditor: could not ask the server how a replace ended', error)
  }
  // another file than the replaced one (by id: a file that moved meanwhile keeps its id)
  const another =
    resource !== null && record.replaces !== undefined && resource.id !== record.replaces
  const notice =
    keptBoth || (another && !recreated) ? 'kept-both' : recreated ? 'recreated' : undefined
  return { keptBoth, recreated, notice }
}

/** Listeners of replaces whose earlier copy goes now ("Use mine in the pages"). */
const replaceListeners = new Set<(record: StagedUpload) => void>()

/** Hears of a replace that is there, whose `thenDelete` copy was queued for its delete now. */
export function onReplaced(listener: (record: StagedUpload) => void): () => void {
  replaceListeners.add(listener)
  return () => replaceListeners.delete(listener)
}

/** Whether the server answered with another name than the one asked for. */
function hasOtherName(r: Pick<StagedUpload, 'path' | 'finalPath'>): boolean {
  return !!r.finalPath && r.finalPath !== r.path
}

/** Whether the server created a finished file under another name than asked. */
function isRenamed(r: StagedUpload): boolean {
  return r.state === 'done' && r.mode === 'create' && hasOtherName(r)
}

/** The path the server gave `r`, and when this browser first heard that it is another one. */
function named(r: StagedUpload, finalPath: string | undefined): Partial<StagedUpload> {
  if (!finalPath) return {}
  if (!hasOtherName({ ...r, finalPath })) return { finalPath, namedAt: undefined }
  return { finalPath, ...(hasOtherName(r) ? {} : { namedAt: Date.now() }) }
}

/** What stays of a renamed file (`renamedItems.ts`); marking it done was its last change. */
function renamedOf(r: StagedUpload): Parameters<typeof rememberRenamed>[0] {
  const { reservationId, type, path, sha256, size, mimeType, owner, namedAt } = r
  return { reservationId, type, path, sha256, size, mimeType, owner, namedAt, doneAt: r.updatedAt }
}

/** The pages of `now` that the server did not hear of with `sent`, or with another actor. */
function unheard(
  now: Pick<StagedUpload, 'documents'>,
  sent: Pick<StagedUpload, 'documents'>,
): StagedUpload['documents'] {
  return now.documents.filter(
    (d) => !sent.documents.some((s) => s.id === d.id && s.actorId === d.actorId),
  )
}

/**
 * The server has the file: the record and its bytes go, after the stores took them. A replace the
 * user should hear of stays with its notice.
 */
async function finish(record: StagedUpload, resource: ResourceModel | null): Promise<void> {
  const final = resource
    ? { finalId: resource.id, ...named(record, resource.path ?? record.finalPath) }
    : {}
  const outcome = record.mode === 'replace' ? await replaceOutcome(record, resource) : {}
  // links that came with an actor since it was registered are corrected all the same
  if (hasOtherName({ ...record, ...final })) await nameNewActors([record], false)
  const marked = await update(record.reservationId, (r) =>
    r.state === 'cancelled' ? null : { state: 'done', ...final, ...outcome },
  )
  // cancelled (or its cancel already told) while the last chunk was on its way: the server has
  // it all the same, and its tombstone has nothing left to cancel
  const afterCancel = !marked || marked.state === 'cancelled'
  const done = { ...(marked ?? record), ...final, state: 'done' as const }
  // right after the mark: a tab that closes in between leaves it to `cleanUpUploads`. A page may
  // have got a new actor while the file was on its way: the server knows the one before
  if (!afterCancel && isRenamed(done))
    rememberRenamed(
      renamedOf(done),
      [...unheard(done, record), ...(done.linked ?? [])].map(documentOf),
    )
  const blob = afterCancel ? undefined : await stagedBlob(record)
  // the copy of an earlier replace goes, also when this one kept both again: it has the same
  // bytes. Queued before the record goes, so a closed tab does not lose it.
  if (!afterCancel && done.mode === 'replace' && done.thenDelete) {
    await queueCopyDelete(done)
    await update(record.reservationId, { thenDelete: undefined })
    for (const listener of replaceListeners) listener(done)
  }
  for (const listener of listeners) listener.done(done, resource, blob, afterCancel)
  if (afterCancel || !done.notice) await uploadQueue().remove(record.reservationId)
}

async function apply(record: StagedUpload, result: ReservationResult): Promise<void> {
  const final = {
    ...named(record, result.path),
    ...(result.id ? { finalId: result.id } : {}),
    ...(result.keptBoth ? { keptBoth: result.keptBoth } : {}),
    ...(result.recreated ? { recreated: true } : {}),
  }
  // an answer for a file cancelled meanwhile changes nothing (`update` finds no record)
  if (result.state === 'done') {
    const current = await update(record.reservationId, (r) =>
      r.state === 'cancelled' ? null : final,
    )
    if (current && current.state !== 'cancelled')
      await finish({ ...current, documents: record.documents }, result.resource ?? null)
  } else if (result.state === 'registered') {
    await update(record.reservationId, (r) =>
      // a page got a new actor meanwhile: it stays staged, and is registered again with it
      r.state === 'staged' && unheard(r, record).length === 0
        ? {
            ...final,
            state: 'registered',
            received: result.received ?? 0,
            reason: undefined,
            message: undefined,
          }
        : null,
    )
  } else if (result.reason === 'foreign-reservation') {
    // its id belongs to another account on the server: the file goes again under a new one
    await restage(record.reservationId)
  } else {
    if (result.reason === 'invalid')
      console.error('mkdocseditor: the server refused a malformed upload', result)
    await update(record.reservationId, (r) =>
      isAsSent(r, record)
        ? {
            ...final,
            state: 'rejected',
            reason: result.reason ?? 'rejected',
            message: result.reason === 'invalid' && result.field ? result.field : result.message,
          }
        : null,
    )
  }
}

interface Registration {
  result: Promise<void>
  /** Ends its requests. */
  abort: AbortController
  startedAt: number
}

/** Aborts with `signal`, or after `timeoutMs`. (`AbortSignal.any` is missing in older browsers.) */
function signalOf(signal: AbortSignal, timeoutMs: number): AbortSignal {
  const both = new AbortController()
  const timer = setTimeout(
    () => both.abort(new DOMException('The server did not answer in time', 'TimeoutError')),
    timeoutMs,
  )
  const end = () => {
    clearTimeout(timer)
    both.abort(signal.reason)
  }
  if (signal.aborted) end()
  else signal.addEventListener('abort', end, { once: true })
  return both.signal
}

/** Registrations running now, per owner: whoever comes first runs it, the others wait for it. */
const registering = new Map<string, Registration>()

/**
 * Registers every staged page, folder and file of the current owner (`POST /reservations/`, at
 * most 100 per call) and stores the answers. Files that link from a page the server does not have
 * yet wait for it. Rejects when the server could not be asked, or refused the whole call.
 */
export function registerStaged(): Promise<void> {
  const owner = currentOwner()
  const key = ownerKey(owner)
  const current = registering.get(key)
  if (current && !current.abort.signal.aborted) return current.result
  const abort = new AbortController()
  const requestSignal = () => signalOf(abort.signal, REGISTER_TIMEOUT_MS)
  const result = (async () => {
    // one that was ended first stores the answers it has; its callers log why it failed
    await current?.result.catch(() => undefined)
    // pages and folders first: files may link from them, and the server looks for them
    await registerPages(deviceLabel(), undefined, requestSignal)
    await nameNewActors(await ownUploads(), true)
    const pages = await ownPages()
    const staged: StagedUpload[] = []
    for (const record of await ownUploads()) {
      if (record.state !== 'staged') continue
      // it links from a page of this browser the server does not have yet
      if (waitsForPage(record, pages)) continue
      // the server refuses the whole call for an empty file (records of older versions)
      if (record.size <= 0)
        await update(record.reservationId, { state: 'rejected', reason: 'empty' })
      else staged.push(record)
    }
    for (let i = 0; i < staged.length; i += REGISTER_BATCH) {
      const batch = staged.slice(i, i + REGISTER_BATCH)
      const results = await useApi().registerReservations(
        batch.map(itemOf),
        deviceLabel(),
        requestSignal(),
      )
      for (const [index, record] of batch.entries()) {
        const result = results[index]
        if (result?.reservationId === record.reservationId) await apply(record, result)
      }
    }
    await sendDue(deviceLabel(), requestSignal)
    gateBypass.delete(key)
  })().finally(() => {
    if (!abort.signal.aborted) endedInRow.delete(key)
    if (registering.get(key)?.abort === abort) registering.delete(key)
  })
  registering.set(key, { result, abort, startedAt: Date.now() })
  return result
}

/**
 * Owners whose last registration failed or took too long: their connects do not wait any more
 * until a registration succeeds, the network or the account changes, or a file is staged.
 */
const gateBypass = new Set<string>()

/** Counts how often the gate was reopened: a failure from before does not open it again. */
let gateRound = 0

/** The network came back, or another account signed in: the gate asks the server again. */
export function reopenGate(): void {
  gateRound++
  gateBypass.clear()
}

/** The network came back while a registration ran: it goes again. */
class NetworkChanged extends ApiError {
  constructor() {
    super('The network changed during the request', 0)
  }
}

/** A network that comes and goes does not end a registration before it ran this long. */
const ONLINE_ABORT_MS = 500

/**
 * After this many registrations in a row that a changed network ended, the next one runs until its
 * answer or its timeout: with a slow server and a network that comes and goes none would finish.
 */
const MAX_ENDED_IN_ROW = 3

/** Registrations that a changed network ended, per owner, since the last one that ran to its end. */
const endedInRow = new Map<string, number>()

/**
 * The network came back: requests from before may hang on the old one, and every connect waits for
 * the registration. The server may have got them all the same: the same items go again, and it
 * answers a repeated registration as it did the first one (`docs/offline-resources.md` section 5).
 */
function onOnline(): void {
  reopenGate()
  for (const [key, { abort, startedAt }] of registering) {
    const ended = endedInRow.get(key) ?? 0
    if (ended >= MAX_ENDED_IN_ROW) continue
    const end = () => {
      if (abort.signal.aborted || registering.get(key)?.abort !== abort) return
      endedInRow.set(key, ended + 1)
      abort.abort(new NetworkChanged())
    }
    // at most the whole time, also when the clock was set back
    const left = Math.min(startedAt + ONLINE_ABORT_MS - Date.now(), ONLINE_ABORT_MS)
    if (left > 0) setTimeout(end, left)
    else end()
  }
}

if (typeof window !== 'undefined') window.addEventListener('online', onOnline)

/** `registerStaged`, again when the network changed meanwhile: for callers that need the answer. */
export async function registerUntilAnswered(): Promise<void> {
  try {
    await registerStaged()
  } catch (error) {
    if (!(error instanceof NetworkChanged)) throw error
    await registerUntilAnswered()
  }
}

/**
 * Awaited before every connect of a document (`docs/offline-resources.md` section 10): the staged
 * pages, folders and files are registered first, so that the server knows them before their
 * links arrive. Files that are on their way may have to be registered again (`nameNewActors`).
 * Opens at once without such items, after the answer, after `GATE_TIMEOUT_MS` or
 * after an error.
 */
export async function uploadGate(timeoutMs = GATE_TIMEOUT_MS): Promise<void> {
  const owner = currentOwner()
  const key = ownerKey(owner)
  if (gateBypass.has(key)) return
  const round = gateRound
  const bypass = () => {
    if (round === gateRound) gateBypass.add(key)
  }
  let open: number
  try {
    open =
      (await stagedPages()).length +
      (await ownUploads()).filter((r) => r.state === 'staged' || isOpenCreate(r)).length +
      dueItems().length
  } catch (error) {
    console.warn('mkdocseditor: could not read the upload queue', error)
    return
  }
  if (open === 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'late'>(
    (resolve) => (timer = setTimeout(() => resolve('late'), timeoutMs)),
  )
  try {
    const outcome = await Promise.race([registerUntilAnswered().then(() => 'done' as const), late])
    if (outcome === 'late') bypass()
  } catch (error) {
    bypass()
    console.warn('mkdocseditor: registering the new files failed', error)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * A page's session has a new actor (after an epoch rebase), which the server has to hear of to tell
 * the links it inserted. The files staged from the page are registered again with it. Files that
 * it only links to keep it for when they are done (`linked`); those that are done, and pages, are
 * registered once more when they got another name (`renamedItems.ts`).
 */
export async function pageActorChanged(page: RebasedPage): Promise<void> {
  const { id, actorId } = page
  const owner = currentOwner()
  const links = linksOf(page.text, page.paths)
  let again = false
  for (const record of await ownUploads()) {
    const link = links.get(record.path)
    if (record.mode !== 'create' || (!link && !record.documents.some((d) => d.id === id))) continue
    const changed = await update(record.reservationId, (r) => {
      if (r.state === 'cancelled' || r.state === 'done') return null
      if (!r.documents.some((d) => d.id === id)) {
        const others = (r.linked ?? []).filter((d) => d.id !== id)
        // once the file has another name, a new link can mean the one that has the name asked for
        const isNoted = others.length < (r.linked?.length ?? 0)
        if (hasOtherName(r) && !(isNoted && typedBefore(page, r))) return null
        return { linked: [...others, { id, actorId, ...link }] }
      }
      return {
        // a refused one waits for the user
        ...(r.state === 'rejected' ? {} : { state: 'staged' as const }),
        // the actors it had before have no unsynced text any more
        documents: r.documents
          .filter((d, i) => d.id !== id || r.documents.findIndex((o) => o.id === id) === i)
          .map((d) => (d.id === id ? { ...d, actorId } : d)),
      }
    })
    again ||= changed?.state === 'staged'
  }
  // one that another tab just marked done, and has not noted yet
  for (const record of await uploadQueue().all())
    if (sameOwner(record.owner, owner) && isRenamed(record)) rememberRenamed(renamedOf(record))
  noteRebased(page, owner)
  if (!again && dueItems().length === 0) return
  // one that runs already may have read the items before: it names the actor before this one
  await registering.get(ownerKey(currentOwner()))?.result.catch((error: unknown) => {
    console.warn('mkdocseditor: registering the new files failed', error)
  })
  await registerUntilAnswered()
}

/**
 * Names the actors that linked to files of `records` in stored edits after these were added: a
 * page's session has another one after each reload, and a link can be cut and pasted. With
 * `restage`, a file that gets one is registered again; its upload goes on where the server is.
 *
 * Only in the pages a file already names. A link that is cut from one of them and pasted into
 * another page keeps the name asked for: it looks the same as one to the file that has that name
 * on the server, which the server would then change to the wrong file.
 */
async function nameNewActors(records: StagedUpload[], restage: boolean): Promise<void> {
  const files = records.filter(isOpenCreate)
  const { store } = localCopies()
  const found = new Map<string, ReservationDocument[]>()
  for (const id of new Set(files.flatMap((r) => r.documents.map((d) => d.id)))) {
    if (!id) continue
    try {
      const copy = await store.get(id)
      // a copy from before a rebase has the actors before it
      if (!copy || rebasedSince(id, copy.savedAt)) continue
      const linking = files.filter((r) => r.documents.some((d) => d.id === id))
      const paths = linking.flatMap((r) =>
        r.documents.filter((d) => d.id === id).map((d) => d.path),
      )
      const wanted = new Set(linking.map((r) => r.path))
      const links = unsentLinks(await loadAutomerge(), id, copy, [copy.path, ...paths], wanted)
      for (const { reservationId, path } of linking)
        found.set(reservationId, [...(found.get(reservationId) ?? []), ...(links.get(path) ?? [])])
    } catch (error) {
      console.warn(`mkdocseditor: could not look for links in the copy of ${id}`, error)
    }
  }
  for (const [reservationId, documents] of found)
    await update(reservationId, (r) => {
      const missing = unheard({ documents }, r).slice(0, MAX_DOCUMENTS - r.documents.length)
      if (!isOpenCreate(r) || missing.length === 0) return null
      return { ...(restage ? { state: 'staged' } : {}), documents: [...r.documents, ...missing] }
    })
}

/** Whether `r` is a new file added to a page, which the server does not have yet. */
function isOpenCreate(r: StagedUpload): boolean {
  return (
    r.mode === 'create' &&
    r.documents.length > 0 &&
    ['staged', 'registered', 'uploading'].includes(r.state)
  )
}

/** Why the runner stopped before everything was sent. */
export type RunOutcome = 'finished' | 'offline' | 'busy' | 'failed'

export interface RunOptions {
  /** Progress of the file being sent. */
  progress?(record: StagedUpload, sent: number): void
  /**
   * The server refused to register the staged files at all (not one by one): they wait, and
   * the registered ones are still sent.
   */
  registrationFailed?(error: unknown): void
}

/** Images first, then the others, each oldest first. */
function sendOrder(a: StagedUpload, b: StagedUpload): number {
  const image = (r: StagedUpload) => (r.mimeType.startsWith('image/') ? 0 : 1)
  return image(a) - image(b) || a.createdAt - b.createdAt
}

/** How often a run registers files that were staged while it ran. */
const MAX_REGISTRATION_ROUNDS = 5

/** Final answers of a `PUT`: the registration is rejected, only the user can act. */
const FINAL_CONFLICTS = ['parent-is-file', 'blocked', 'invalid-name']

/** The uploads under way in this tab, to stop them on cancel. */
const sending = new Map<string, AbortController>()

function isAbort(error: unknown): boolean {
  // by name: a DOMException of another realm (a worker, a test) fails instanceof
  return (
    typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
  )
}

/**
 * Sends the bytes of one registered file in chunks, resuming where the server is. Resolves with
 * `again` when it needs a new registration first, `skipped` when another open tab holds its
 * bytes, `cancelled` when it was given up meanwhile.
 */
async function send(
  record: StagedUpload,
  options: RunOptions,
): Promise<'done' | 'again' | 'rejected' | 'skipped' | 'cancelled'> {
  const id = record.reservationId
  const blob = await uploadQueue().blob(record.sha256)
  if (!blob) {
    if (record.memoryTab && (await tabAlive(record.memoryTab))) return 'skipped'
    await update(id, (r) =>
      r.state === 'cancelled'
        ? null
        : {
            state: 'rejected',
            reason: 'lost',
            message: 'The file is not in this browser any more.',
          },
    )
    return 'rejected'
  }
  const controller = new AbortController()
  sending.set(id, controller)
  try {
    if (!(await update(id, (r) => (r.state === 'registered' ? { state: 'uploading' } : null))))
      return 'cancelled'
    for (;;) {
      // read again before every chunk: a cancel or a new registration may have come meanwhile
      const current = await uploadQueue().get(id)
      if (!current || current.state === 'cancelled') return 'cancelled'
      if (current.state !== 'uploading') return 'again'
      const offset = current.received ?? 0
      const chunk = blob.slice(offset, Math.min(offset + CHUNK_BYTES, blob.size))
      try {
        const answer = await useApi().putReservationContent(
          id,
          chunk,
          offset,
          blob.size,
          (loaded) => options.progress?.(current, offset + loaded),
          controller.signal,
        )
        if (answer.kind === 'done') {
          await finish(current, answer.resource)
          return 'done'
        }
        // also when it was registered again meanwhile, whose answer is from before this part
        await update(id, (r) =>
          r.state === 'uploading' || r.state === 'registered'
            ? { received: answer.received, hashFailures: 0 }
            : null,
        )
      } catch (error) {
        if (isAbort(error)) return 'cancelled'
        if (!(error instanceof ApiError)) throw error
        const reason = String(error.details.reason ?? '')
        if (error.status === 409 && reason === 'offset') {
          const received = Number(error.details.received ?? 0)
          await update(id, (r) => (r.state === 'uploading' ? { received } : null))
          continue
        }
        if (error.status === 403 && reason === 'foreign-reservation') {
          await restage(id)
          return 'cancelled'
        }
        if (error.status === 409 && FINAL_CONFLICTS.includes(reason)) {
          await update(id, (r) =>
            r.state === 'cancelled' ? null : { state: 'rejected', reason, message: error.message },
          )
          return 'rejected'
        }
        if (
          error.status === 404 ||
          (error.status === 409 && ['size', 'state', 'changed'].includes(reason))
        ) {
          await update(id, (r) =>
            r.state === 'cancelled' ? null : { state: 'staged', received: 0 },
          )
          return 'again'
        }
        if (error.status === 422) {
          const failures = (current.hashFailures ?? 0) + 1
          if (failures >= MAX_HASH_FAILURES) {
            await update(id, (r) =>
              r.state === 'cancelled'
                ? null
                : { state: 'rejected', reason: 'hash-mismatch', message: error.message },
            )
            return 'rejected'
          }
          await update(id, (r) =>
            r.state === 'uploading' ? { received: 0, hashFailures: failures } : null,
          )
          continue
        }
        if (error.status === 413) {
          await update(id, (r) =>
            r.state === 'cancelled'
              ? null
              : { state: 'rejected', reason: 'too-large', message: error.message },
          )
          return 'rejected'
        }
        throw error
      }
    }
  } finally {
    if (sending.get(id) === controller) sending.delete(id)
  }
}

/**
 * Tells the server of the files given up while it was out of reach (`cancelled` records), and
 * drops each record once it heard. `offline` when it could not be reached.
 */
export async function sendCancels(): Promise<'sent' | 'offline'> {
  const owner = currentOwner()
  const queue = uploadQueue()
  for (const record of await queue.all()) {
    if (record.state !== 'cancelled') continue
    const own = record.cancel !== 'hash' && sameOwner(record.owner, owner)
    // another account's file: any editor of the same server may cancel it with its hash
    const byHash = record.cancel === 'hash' && record.owner.server === owner.server
    if (!own && !byHash) continue
    if (Date.now() - (record.cancelledAt ?? record.updatedAt) > MAX_CANCEL_AGE_MS) {
      console.warn('mkdocseditor: a cancelled upload never reached the server, it is dropped')
      await queue.remove(record.reservationId)
      continue
    }
    try {
      await useApi().cancelReservation(record.reservationId, byHash ? record.cancelHash : undefined)
      await queue.remove(record.reservationId)
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      if (error.isNetworkError) return 'offline'
      // not this account's, and the hash does not prove otherwise: nothing to cancel here
      if (error.status === 403 && error.details.reason === 'foreign-reservation') {
        console.warn('mkdocseditor: the server keeps an upload of another account', error)
        await queue.remove(record.reservationId)
        continue
      }
      // the server keeps it (a busy server, a session that ended; a reader may not cancel another
      // account's file). A 404 that is not about the reservation comes from a proxy while the
      // server restarts
      if (
        error.status >= 500 ||
        [401, 403, 408, 429].includes(error.status) ||
        (error.status === 404 && !error.isGone)
      ) {
        // an outage must not use up the refusals: only a 403 counts
        const failures = (record.cancelFailures ?? 0) + (error.status === 403 ? 1 : 0)
        if (failures >= MAX_CANCEL_REFUSALS) {
          console.warn(
            'mkdocseditor: the server never took a cancelled upload, it is dropped',
            error,
          )
          await queue.remove(record.reservationId)
        } else {
          console.warn('mkdocseditor: the server did not take a cancelled upload yet', error)
          if (failures !== (record.cancelFailures ?? 0))
            await queue.patch(record.reservationId, { cancelFailures: failures })
        }
        continue
      }
      console.warn('mkdocseditor: the server refused a cancelled upload, it is dropped', error)
      await queue.remove(record.reservationId)
    }
  }
  return 'sent'
}

/**
 * Files whose bytes only this tab holds that another tab marked `lost` (it could not tell this
 * tab was open): they go on from the start while this tab still has the bytes.
 */
export async function reviveLost(): Promise<void> {
  for (const record of await ownUploads()) {
    if (record.state !== 'rejected' || record.reason !== 'lost' || record.memoryTab !== TAB_ID)
      continue
    if (!(await uploadQueue().blob(record.sha256))) continue
    await update(record.reservationId, (r) =>
      r.state === 'rejected' && r.reason === 'lost'
        ? { state: 'staged', reason: undefined, message: undefined, dismissed: undefined }
        : null,
    )
  }
}

/**
 * Registers what is staged, then sends the registered files one at a time: images first, oldest
 * first. Runs in one tab at a time (`navigator.locks`); `busy` when another tab runs it, after
 * sending the files whose bytes only this tab holds (`memoryTab`).
 */
export async function runUploads(options: RunOptions = {}): Promise<RunOutcome> {
  await reviveLost()
  const run = async (all: boolean): Promise<RunOutcome> => {
    if (all && (await sendCancels()) === 'offline') return 'offline'
    const registrations = new Map<string, number>()
    const skipped = new Set<string>()
    let registrationError: unknown = null
    // files staged during the run (a new id after `foreign-reservation`) are registered too,
    // within bounds
    const tried = new Set<string>()
    // with its pages: one whose page got a new actor meanwhile goes again
    const attempt = (r: StagedUpload) =>
      [r.reservationId, ...r.documents.map((d) => `${d.id} ${d.actorId}`)].join('\n')
    let rounds = 0
    for (;;) {
      if (all && registrationError === null) {
        let staged: StagedUpload[] = []
        try {
          staged = (await ownUploads()).filter((r) => r.state === 'staged')
          staged.forEach((r) => tried.add(attempt(r)))
          // a file sent just now under another name may be due: a page that links to it got a new
          // actor while it was on its way
          if (staged.length > 0 || dueItems().length > 0) await registerStaged()
        } catch (error) {
          if (error instanceof ApiError && error.isNetworkError) return 'offline'
          // the registered files still go
          registrationError = error
          console.warn('mkdocseditor: registering the new files failed', error)
          // due items are only links to correct: the user waits for no file
          if (staged.length > 0) options.registrationFailed?.(error)
        }
      }
      const next = (await ownUploads())
        .filter((r) => r.state === 'registered' || r.state === 'uploading')
        .filter((r) => all || r.memoryTab === TAB_ID)
        .filter((r) => !skipped.has(r.reservationId))
        .filter((r) => (registrations.get(r.reservationId) ?? 0) < MAX_REREGISTRATIONS)
        .sort(sendOrder)[0]
      if (!next) {
        const fresh = (await ownUploads()).some(
          (r) => r.state === 'staged' && !tried.has(attempt(r)),
        )
        if (all && registrationError === null && fresh && ++rounds <= MAX_REGISTRATION_ROUNDS)
          continue
        return registrationError === null ? 'finished' : 'failed'
      }
      try {
        const result = await send(next, options)
        if (result === 'skipped') skipped.add(next.reservationId)
        if (result === 'again') {
          registrations.set(next.reservationId, (registrations.get(next.reservationId) ?? 0) + 1)
          // in this tab, without the runner's lock: no registration, so not again
          if (!all) skipped.add(next.reservationId)
        }
      } catch (error) {
        return outcomeOf(error)
      }
    }
  }
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!locks) return run(true)
  const outcome = await locks.request(RUNNER_LOCK, { ifAvailable: true }, async (lock) =>
    lock ? run(true) : null,
  )
  if (outcome !== null) return outcome
  const own = await run(false)
  return own === 'finished' ? 'busy' : own
}

const RUNNER_LOCK = 'mkdocseditor-upload-runner'

/** Resolves once no tab runs the uploads any more (`busy`), at once without `navigator.locks`. */
export async function runnerFree(): Promise<void> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!locks) return
  await locks.request(RUNNER_LOCK, async () => undefined)
}

function outcomeOf(error: unknown): RunOutcome {
  if (error instanceof ApiError && error.isNetworkError) return 'offline'
  console.warn('mkdocseditor: uploading stopped', error)
  return 'failed'
}

/**
 * Try again: a rejected file is registered anew. A file whose registration belongs to another
 * account, or whose bytes differ from what the server has under it, gets a new reservation id. One
 * whose own page is gone goes with the other pages that link to it, when there are any.
 */
export async function retryUpload(reservationId: string): Promise<void> {
  const queue = uploadQueue()
  const record = await queue.get(reservationId)
  if (!record || record.state === 'cancelled') return
  if (record.reason === 'foreign-reservation') {
    await restage(reservationId)
  } else if (record.reason === 'changed') {
    // its registration is this account's on the server, and goes
    if (await stageCopy(record, ownerTombstone())) await tellCancels()
  } else {
    await update(reservationId, (r) =>
      r.state === 'rejected'
        ? {
            state: 'staged',
            received: 0,
            hashFailures: 0,
            reason: undefined,
            message: undefined,
            dismissed: undefined,
            // the pages it was added to are gone, but others link to it
            ...(r.reason === 'page-deleted' && r.linked?.length
              ? { documents: r.linked, linked: undefined }
              : {}),
          }
        : null,
    )
  }
  gateBypass.clear()
}

/**
 * Stages a file again under a new reservation id, from the start, and retires the old record in
 * the same transaction (`tombstone`: it becomes one, else it goes). False when its bytes are gone
 * (it is then rejected as `lost`) or it was given up meanwhile.
 */
async function stageCopy(
  record: StagedUpload,
  tombstone?: Partial<StagedUpload>,
): Promise<boolean> {
  const queue = uploadQueue()
  const blob = await queue.blob(record.sha256)
  if (!blob) {
    await update(record.reservationId, (r) =>
      r.state === 'cancelled'
        ? null
        : {
            state: 'rejected',
            reason: 'lost',
            message: 'The file is not in this browser any more.',
          },
    )
    return false
  }
  try {
    await queue.stage(
      {
        ...record,
        reservationId: crypto.randomUUID(),
        state: 'staged',
        received: 0,
        hashFailures: 0,
        reason: undefined,
        message: undefined,
        dismissed: undefined,
        finalId: undefined,
        finalPath: undefined,
        namedAt: undefined,
        keptBoth: undefined,
        recreated: undefined,
        notice: undefined,
        memoryTab: undefined,
        updatedAt: Date.now(),
      },
      blob,
      { retire: { reservationId: record.reservationId, tombstone } },
    )
  } catch (error) {
    if (!(error instanceof RetiredGoneError)) throw error
    console.warn('mkdocseditor: an upload was given up before it could go again', error)
    return false
  }
  gateBypass.clear()
  return true
}

/**
 * The server says the reservation id of a file belongs to another account: the file is staged
 * again under a new id. The old record just goes, there is nothing of this account to cancel.
 */
async function restage(reservationId: string): Promise<void> {
  const record = await uploadQueue().get(reservationId)
  if (!record || record.state === 'cancelled' || record.state === 'done') return
  await stageCopy(record)
}

/**
 * Gives a file up: its bytes go, and the server drops its registration (`DELETE`, fine for one it
 * does not know). When the server cannot be reached, the record stays as `cancelled` until the
 * runner could tell it.
 */
export async function cancelUpload(reservationId: string): Promise<void> {
  sending.get(reservationId)?.abort()
  const queue = uploadQueue()
  const record = await queue.patch(reservationId, (r) =>
    r.state === 'cancelled' ? null : ownerTombstone(),
  )
  if (!record) return
  if (!sameOwner(record.owner, currentOwner())) return
  // also a staged one: the answer of its registration may have been lost
  await tellCancels()
}

/** A file its account gave up: its bytes are gone, the server still has to hear of it. */
function ownerTombstone(): Partial<StagedUpload> {
  return {
    state: 'cancelled',
    cancel: 'owner',
    sha256: '',
    memoryTab: undefined,
    cancelledAt: Date.now(),
    cancelFailures: 0,
  }
}

/**
 * A cancel the server refuses (`403`: a reader now) is dropped after this many answers; one that
 * cannot reach the server, or meets a busy one, only after `MAX_CANCEL_AGE_MS`. The server lets
 * the registration expire on its own.
 */
const MAX_CANCEL_REFUSALS = 20
const MAX_CANCEL_AGE_MS = 30 * 24 * 60 * 60 * 1000

async function tellCancels(): Promise<void> {
  if ((await sendCancels()) === 'offline')
    console.warn('mkdocseditor: offline, the server hears of the cancelled upload later')
}

/**
 * Drops the files of other accounts from this browser. Those of this server are cancelled there
 * too, as far as possible: any editor may, with the file's hash (`DELETE …?sha256=`).
 */
export async function discardUploads(records: readonly StagedUpload[]): Promise<void> {
  const queue = uploadQueue()
  const server = currentOwner().server
  for (const record of records) {
    if (record.owner.server !== server) {
      await queue.remove(record.reservationId)
      continue
    }
    const hash = record.sha256
    await queue.patch(record.reservationId, (r) =>
      r.state === 'cancelled'
        ? null
        : {
            state: 'cancelled',
            cancel: 'hash',
            cancelHash: hash,
            sha256: '',
            memoryTab: undefined,
            cancelledAt: Date.now(),
            cancelFailures: 0,
          },
    )
  }
  await sendCancels().catch((error: unknown) => {
    console.warn('mkdocseditor: could not cancel the discarded uploads on the server', error)
  })
}

/**
 * The server's list of registered files (`GET /reservations/`): the files of this browser take
 * the path and id it has for them (a move changed them, section 9). Resolves with whether one did.
 */
export async function adoptReservations(
  list: readonly { reservationId: string; path: string; id: string }[],
): Promise<boolean> {
  const byId = new Map(list.map((r) => [r.reservationId, r]))
  let changed = false
  for (const record of await ownUploads()) {
    const known = byId.get(record.reservationId)
    if (!known || (known.path === record.finalPath && known.id === record.finalId)) continue
    await update(record.reservationId, (r) => {
      if (r.state === 'cancelled' || r.state === 'done') return null
      changed = true
      return { ...named(r, known.path), finalId: known.id }
    })
  }
  return changed
}

/** Closes the notice of a rejected file; it stays listed as failed until the user acts. */
export async function dismissUpload(reservationId: string): Promise<void> {
  await update(reservationId, (r) => (r.state === 'rejected' ? { dismissed: true } : null))
}

/** The bytes of a staged file, for the preview, downloads and printing. */
export async function stagedBlob(record: Pick<StagedUpload, 'sha256'>): Promise<Blob | undefined> {
  return record.sha256 ? uploadQueue().blob(record.sha256) : undefined
}

/** Closes the notice of a finished replace ("Keep both", or after acting on it): it goes. */
export async function closeReplaceNotice(reservationId: string): Promise<void> {
  const record = await uploadQueue().get(reservationId)
  if (record?.state === 'done') await uploadQueue().remove(reservationId)
}

/**
 * "Use mine in the pages" after a replace that kept both: the version that stayed is replaced
 * with this one (its hash is the base now), and once that is there, the copy next to it goes.
 * False when the notice is gone or its bytes are not in this browser any more.
 */
export async function useMineInPages(
  reservationId: string,
  copyBacklinks?: string[],
): Promise<boolean> {
  const queue = uploadQueue()
  const record = await queue.get(reservationId)
  const kept = record?.keptBoth
  if (!record || record.state !== 'done' || !kept || !record.finalId) return false
  const blob = await stagedBlob(record)
  if (!blob) return false
  const now = Date.now()
  try {
    await queue.stage(
      {
        ...record,
        reservationId: crypto.randomUUID(),
        state: 'staged',
        mode: 'replace',
        path: kept.path,
        base: { sha256: kept.sha256 },
        replaces: kept.id,
        thenDelete: {
          id: record.finalId,
          path: record.finalPath ?? record.path,
          sha256: record.sha256,
          ...(copyBacklinks ? { backlinks: copyBacklinks } : {}),
        },
        documents: [],
        received: 0,
        hashFailures: 0,
        reason: undefined,
        message: undefined,
        dismissed: undefined,
        finalId: undefined,
        finalPath: undefined,
        namedAt: undefined,
        keptBoth: undefined,
        recreated: undefined,
        notice: undefined,
        memoryTab: undefined,
        createdAt: now,
        updatedAt: now,
      },
      blob,
      { retire: { reservationId } },
    )
  } catch (error) {
    if (!(error instanceof RetiredGoneError)) throw error
    return false
  }
  gateBypass.clear()
  return true
}
