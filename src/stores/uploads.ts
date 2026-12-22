import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'

import { ApiError, useApi, useAuthApi } from '@/api'
import type { Reservation, ReservationDocument, ResourceModel } from '@/api'
import { formatSize } from '@/services/icons'
import { MessageError } from '@/services/messageError'
import { loadedModelFile } from '@/services/models'
import { pendingLabel } from '@/services/pendingUploads'
import { openingKeepsBytes } from '@/services/previewBytes'
import { encodeSegment } from '@/services/linkPath'
import { plural } from '@/services/names'
import {
  cachedResourceObjectUrl,
  forgetLocalUrl,
  holdVersions,
  isResourceLoaded,
  objectUrlBlob,
  resourceBlob,
  resourceVersion,
  seedResourceUrl,
  setLocalBytes,
} from '@/services/resourceUrls'
import { sanitizeFileName, shrinkImage, stagedName } from '@/services/upload'
import { useAuthStore } from '@/stores/auth'
import { useDeletesStore } from '@/stores/deletes'
import { useLiveStore } from '@/stores/live'
import { useNotifyStore } from '@/stores/notify'
import { useTransfersStore } from '@/stores/transfers'
import type { TransferHandle } from '@/stores/transfers'
import { useTreeStore } from '@/stores/tree'
import { dueItems } from '@/sync/renamedItems'
import { onQueueOutdated, sameOwner, uploadQueue } from '@/sync/uploadQueue'
import type { StagedUpload } from '@/sync/uploadQueue'
import {
  adoptReservations,
  cancelUpload,
  cleanUpUploads,
  closeReplaceNotice,
  currentOwner,
  discardUploads,
  dismissUpload,
  onReplaced,
  onUploads,
  reopenGate,
  replaceNotices as storedReplaceNotices,
  retryUpload,
  reviveLost,
  runUploads,
  runnerFree,
  sha256Hex,
  stageFile,
  stagedBlob,
  useMineInPages,
} from '@/sync/uploads'

/** After a failed run, the next one starts this much later (and on `online`). */
const RETRY_MS = 60_000
/** How long a replace waits for the tree, to see whether the file has a newer version. */
const TREE_TIMEOUT_MS = 10_000
/** The largest file added offline, when the server's limit is not known: its default. */
const OFFLINE_MAX_BYTES = 64 * 1024 * 1024
/** Where the server's last known upload limit is kept, per server, for adding files offline. */
const LIMIT_KEY = 'mkdocseditor-max-upload-bytes'

/** Offline, a replace needs the file here: it names the version it replaces by its hash. */
function replaceNeedsFile(resource: ResourceModel): string {
  const verb = openingKeepsBytes(resource) ? 'Open' : 'Download'
  return `${verb} the file once while online to replace it offline.`
}

/** What became of a replace; `failed` told the user why. */
export type ReplaceOutcome = 'staged' | 'failed' | 'changed'

/** Who inserts the link to the new files: the session of a page. */
export interface LinkSource {
  documentId: string
  actorId: string
  /** The path of the page. */
  path: string
}

/**
 * Whether a record is a new version that takes the place of its file: a replace, unless the server
 * kept both (the new version is a file of its own then) or brought a deleted file back.
 */
export function replacing(record: StagedUpload): boolean {
  return record.mode === 'replace' && !record.keptBoth && !record.recreated
}

/** The file of a record, as the tree shows it until the server has it. */
export function pendingResource(record: StagedUpload): ResourceModel {
  const path = record.finalPath ?? record.path
  const replaces = replacing(record) ? (record.finalId ?? record.replaces) : undefined
  return {
    type: 'resource',
    id: replaces ?? record.finalId ?? `staged:${record.reservationId}`,
    name: path.split('/').pop() ?? path,
    path,
    filesize: record.size,
    modtime: new Date(record.createdAt).toISOString(),
    mimeType: record.mimeType,
    pending: {
      reservationId: record.reservationId,
      state: record.state === 'done' || record.state === 'cancelled' ? 'uploading' : record.state,
      received: record.received,
      reason: record.reason,
      message: record.message,
      ...(replaces ? { replaces } : {}),
      ...(record.mode === 'create' && record.finalPath && record.finalPath !== record.path
        ? {
            requestedPath: record.path,
            documentIds: [...record.documents, ...(record.linked ?? [])].flatMap((d) =>
              d.id ? [d.id] : [],
            ),
          }
        : {}),
    },
  }
}

/** The states of `GET /reservations/` whose file is not in the tree yet. */
const PENDING_STATES: Partial<
  Record<Reservation['state'], 'registered' | 'uploading' | 'rejected'>
> = { registered: 'registered', receiving: 'uploading', rejected: 'rejected' }

/** A file another browser registered, as the tree shows it until the server has it; or null. */
export function reservedResource(reservation: Reservation): ResourceModel | null {
  const state = PENDING_STATES[reservation.state]
  if (!state) return null
  return {
    type: 'resource',
    id: reservation.id,
    name: reservation.path.split('/').pop() ?? reservation.path,
    path: reservation.path,
    filesize: reservation.size,
    modtime: reservation.updatedAt,
    mimeType: reservation.mimeType,
    pending: {
      reservationId: reservation.reservationId,
      state,
      received: reservation.received,
      reason: reservation.reason,
      message: reservation.message,
      uploader: { ...reservation.uploader, device: reservation.device || undefined },
    },
  }
}

/**
 * Files added in this browser until the server has them (`docs/offline-resources.md` of the
 * backend, section 20): staged first, online too, then registered and sent in the background.
 * They show in the tree from their stored copy right away.
 */
export const useUploadsStore = defineStore('uploads', () => {
  const tree = useTreeStore()
  /** The files of the signed-in account on this server that the server does not have yet. */
  const records = shallowRef<StagedUpload[]>([])
  /** Files of other accounts on this server waiting in this browser: only counted. */
  const foreign = shallowRef<StagedUpload[]>([])
  /** Files for other servers waiting in this browser: only counted. */
  const otherServers = shallowRef<StagedUpload[]>([])
  /** Finished replaces of the account with a notice: kept both, or brought a deleted file back. */
  const replaceNotices = shallowRef<StagedUpload[]>([])
  /** Reservation ids this tab knows: a new one from another tab is a file to send. */
  let known = new Set<string>()
  /** What the last refused registration said, so it is told once. */
  let toldRegistration = ''
  /** Bytes sent of the files under way, by reservation id. */
  const sent = ref<Record<string, number>>({})
  let started = false
  let running: Promise<void> | null = null
  let again = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let maxBytes: Promise<number | null> | null = null
  /** The file whose upload the user wants to give up: the confirmation shows while set. */
  const cancelling = ref<ResourceModel | null>(null)

  /** `GET /reservations/`: the files registered by every browser, this one's too. */
  const reservations = shallowRef<Reservation[]>([])
  let fetching: Promise<void> | null = null
  let fetchAgain = false
  /** What the list showed last: a fetch that changes nothing leaves the tree alone. */
  let reservationsKey = ''

  const resources = computed(() => {
    const own = records.value.map(pendingResource)
    // the signed-in account's files of this browser show from the queue; every other file the
    // server knows, also one another account left in this browser, shows from the server's list
    const here = new Set(records.value.map((r) => r.reservationId))
    const others = reservations.value
      .filter((r) => !here.has(r.reservationId))
      .map(reservedResource)
      .filter((r): r is ResourceModel => r !== null)
    return [...own, ...others]
  })
  watch(resources, (next) => tree.setPending(next))

  /** A busy wiki changes its tree many times a second: the list is fetched at most this often. */
  const FETCH_EVERY_MS = 1_000
  let lastFetchAt = 0
  let fetchTimer: ReturnType<typeof setTimeout> | undefined

  /** Fetches the list soon: at once, or once `FETCH_EVERY_MS` passed since the last fetch. */
  function scheduleFetch(): void {
    if (fetchTimer !== undefined) return
    const wait = lastFetchAt + FETCH_EVERY_MS - Date.now()
    if (wait <= 0) {
      void fetchReservations()
      return
    }
    fetchTimer = setTimeout(() => {
      fetchTimer = undefined
      void fetchReservations()
    }, wait)
  }

  /** Fetches the registered files again; a call while it runs makes it run once more. */
  function fetchReservations(): Promise<void> {
    if (fetching) {
      fetchAgain = true
      return fetching
    }
    fetching = (async () => {
      do {
        fetchAgain = false
        lastFetchAt = Date.now()
        try {
          const list = await useApi().getReservations()
          // only what the tree shows: finished files change nothing, and this browser's own
          // files show their progress from the queue
          const key = list
            .filter((r) => PENDING_STATES[r.state])
            .map((r) =>
              (byReservation(r.reservationId)
                ? [r.reservationId, r.id, r.path]
                : [r.reservationId, r.id, r.state, r.received, r.path, r.reason ?? '']
              ).join('\u0000'),
            )
            .join('\n')
          if (key !== reservationsKey) {
            reservationsKey = key
            reservations.value = list
          }
          // a move changed the path of a file of this browser
          if (await adoptReservations(list)) await refresh()
        } catch (error) {
          // a server without reservations has none; offline, the last list stays
          if (error instanceof ApiError && error.status === 404) {
            reservationsKey = ''
            reservations.value = []
          } else console.warn('mkdocseditor: could not fetch the files waiting for upload', error)
        }
      } while (fetchAgain)
    })().finally(() => (fetching = null))
    return fetching
  }

  /** Reads the queue again; resolves with whether it has new files to send. */
  async function refresh(): Promise<boolean> {
    const owner = currentOwner()
    const all = (await uploadQueue().all()).filter(
      (r) => r.state !== 'done' && r.state !== 'cancelled',
    )
    records.value = all
      .filter((r) => sameOwner(r.owner, owner))
      .sort((a, b) => a.createdAt - b.createdAt)
    foreign.value = all.filter((r) => r.owner.server === owner.server && !sameOwner(r.owner, owner))
    otherServers.value = all.filter((r) => r.owner.server !== owner.server)
    replaceNotices.value = (await storedReplaceNotices()).sort((a, b) => a.updatedAt - b.updatedAt)
    const fresh = records.value.some((r) => r.state === 'staged' && !known.has(r.reservationId))
    known = new Set(all.map((r) => r.reservationId))
    return fresh
  }

  function byReservation(reservationId: string): StagedUpload | undefined {
    return records.value.find((r) => r.reservationId === reservationId)
  }

  /** Starts watching the queue and sending; once, when the wiki is shown. */
  function start(): void {
    if (started) return
    started = true
    setLocalBytes(async (resource) => {
      const id = resource.pending?.reservationId
      const record = id ? (byReservation(id) ?? (await uploadQueue().get(id))) : undefined
      return record ? stagedBlob(record) : undefined
    })
    // another tab staged a file: this one may hold the runner's lock
    uploadQueue().onChange(
      (remote) =>
        void refresh()
          .then((fresh) => {
            if (remote && fresh) runSoon()
          })
          .catch((error: unknown) => {
            console.warn('mkdocseditor: could not read the new files', error)
          }),
    )
    onUploads({
      done(record, resource, blob, afterCancel) {
        // the preview switches to the server's file without downloading it again; bytes that
        // opening the file would not keep are not kept here either
        if (resource && blob && openingKeepsBytes(resource)) seedResourceUrl(resource, blob)
        forgetLocalUrl(record.reservationId)
        if (afterCancel)
          useNotifyStore().push(
            `“${resource?.name ?? pendingResource(record).name}” reached the server before the cancel. Delete it there if you do not need it.`,
          )
        void tree.load().catch((error: unknown) => {
          console.warn('mkdocseditor: could not load the tree after an upload', error)
        })
      },
    })
    // "Use mine in the pages" is there: the delete of the copy the earlier replace left is queued
    onReplaced(() => useDeletesStore().runSoon())
    // a newer version of the app in another tab: this one cannot keep files any more
    let toldOutdated = false
    onQueueOutdated(() => {
      if (toldOutdated) return
      toldOutdated = true
      useNotifyStore().push(
        'A newer version of the wiki is open in another tab. Reload this tab to keep adding files.',
      )
    })
    window.addEventListener('online', runSoon)
    // the browser can say `online` a moment before the server can be reached
    watch(
      () => useLiveStore().connectionLost,
      (lost) => {
        if (!lost) runSoon()
      },
    )
    // back to this tab: what another tab gave up for lost while this one slept goes on
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') runSoon()
    })
    // another account: its files, and the gate asks the server again
    watch(
      () => useAuthStore().user?.id,
      () => {
        reopenGate()
        reservationsKey = ''
        reservations.value = []
        void refresh()
          .then(run)
          .catch((error: unknown) => {
            console.warn('mkdocseditor: could not send the files of this account', error)
          })
        void fetchReservations()
      },
    )
    // `reservations-changed`, a tree change, a new connection; a busy wiki sends many
    watch(
      () => useLiveStore().reservationsVersion,
      () => scheduleFetch(),
    )
    void cleanUpUploads()
      .catch((error: unknown) => console.warn('mkdocseditor: could not clean up uploads', error))
      .then(refresh)
      .then(run)
      .catch((error: unknown) => console.warn('mkdocseditor: could not send the new files', error))
    void fetchReservations()
  }

  /** Says once that the server refused to register the new files at all. */
  function registrationFailed(error: unknown): void {
    const text = error instanceof ApiError ? error.message : String(error)
    const key = `${text} ${records.value.map((r) => r.reservationId).join(' ')}`
    if (key === toldRegistration) return
    toldRegistration = key
    useNotifyStore().error(error, 'The server did not take the new files')
  }

  /** `run` for timers and listeners: a failure is logged, the next event tries again. */
  function runSoon(): void {
    run().catch((error: unknown) => {
      console.warn('mkdocseditor: could not send the new files', error)
    })
  }

  /** Registers and sends what is waiting; a call while it runs makes it run once more. */
  function run(): Promise<void> {
    if (running) {
      again = true
      return running
    }
    clearTimeout(retryTimer)
    running = (async () => {
      do {
        again = false
        // files of this tab another tab gave up for lost
        await reviveLost()
        await refresh()
        const cancels = (await uploadQueue().all()).some((r) => r.state === 'cancelled')
        const waiting = records.value.some((r) => r.state !== 'rejected')
        // due: links to a renamed file or page the server still has to correct
        if (!cancels && !waiting && dueItems().length === 0) return
        let label = ''
        const outcome = await useTransfersStore().track('Uploading', (handle: TransferHandle) =>
          runUploads({
            progress(record, bytes) {
              const name = pendingResource(record).name
              if (name !== label) {
                label = name
                handle.relabel(`Uploading “${name}”`)
              }
              handle.progress(bytes, record.size)
              sent.value = { ...sent.value, [record.reservationId]: bytes }
            },
            registrationFailed,
          }),
        )
        sent.value = {}
        await refresh()
        if (outcome === 'failed' || outcome === 'offline')
          retryTimer = setTimeout(runSoon, RETRY_MS)
        // another tab sends: once it is done, whatever is left goes from here
        if (outcome === 'busy')
          void runnerFree()
            .then(run)
            .catch((error: unknown) => {
              console.warn('mkdocseditor: could not send the files after another tab', error)
            })
      } while (again)
    })().finally(() => (running = null))
    return running
  }

  /**
   * Whether the server cannot be reached now: the browser is offline, the live connection broke,
   * or the tree came from the stored copy. `navigator.onLine` alone says yes on a network
   * without the server (the wiki is often only reachable at home).
   */
  function serverUnreachable(): boolean {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return true
    if (useLiveStore().connectionLost) return true
    const failure = tree.error
    return failure instanceof ApiError && (failure.isNetworkError || failure.status >= 500)
  }

  /**
   * The largest file the server takes, when it said so; null without a limit. Offline, the limit
   * it said last, else its default: a larger file would be read into memory for nothing.
   */
  function maxUploadBytes(): Promise<number | null> {
    const key = `${LIMIT_KEY} ${currentOwner().server}`
    maxBytes ??= useAuthApi()
      .serverInfo()
      .then((info) => {
        const limit = info.maxUploadBytes ?? null
        localStorage.setItem(key, limit === null ? 'none' : String(limit))
        return limit
      })
      .catch((error: unknown) => {
        maxBytes = null
        console.warn('mkdocseditor: no server info for the upload limit', error)
        const kept = localStorage.getItem(key)
        if (kept === 'none') return null
        return kept ? Number(kept) : OFFLINE_MAX_BYTES
      })
    return maxBytes
  }

  /**
   * Adds files to a folder: stored in this browser and shown at once, uploaded in the background.
   * Resolves with the files as the tree shows them, in order. `link`: the page the links to them
   * go into. Files above the server's limit are refused here, with a message.
   */
  async function stage(
    sectionId: string,
    files: readonly File[],
    link?: LinkSource | null,
  ): Promise<ResourceModel[]> {
    const section = tree.section(sectionId)
    if (!section) throw new Error('Folder not found')
    const folderPath = tree.path(sectionId)
    const offline = serverUnreachable()
    const limit = await maxUploadBytes()
    const notify = useNotifyStore()
    const created: ResourceModel[] = []
    for (const file of files) {
      const reservationId = crypto.randomUUID()
      if (file.size === 0) {
        notify.error(
          new MessageError(`“${file.name}” is empty: there is nothing to upload.`),
          'Empty file',
        )
        continue
      }
      // checked before the file is read: a huge one is not loaded for nothing
      if (limit !== null && file.size > limit) {
        notify.error(
          new MessageError(
            `“${file.name}” is larger than the ${formatSize(limit)} the server takes.`,
          ),
          'File too large',
        )
        continue
      }
      const blob = await shrinkImage(file)
      // the names of the files added just now are taken too
      const current = tree.section(sectionId) ?? section
      const name = stagedName(
        { ...current, resources: [...current.resources, ...created] },
        sanitizeFileName(file.name),
        reservationId,
        offline,
      )
      const path = folderPath ? `${folderPath}/${name}` : name
      // the link a page in the same folder gets (`markdownFor`)
      const sameFolder = link && tree.parentOf(link.documentId)?.id === sectionId
      const documents: ReservationDocument[] = link
        ? [
            {
              id: link.documentId,
              actorId: link.actorId,
              path: link.path,
              ...(sameFolder ? { destination: encodeSegment(name) } : {}),
            },
          ]
        : []
      let staged: Awaited<ReturnType<typeof stageFile>>
      try {
        staged = await stageFile({
          reservationId,
          blob,
          path,
          mimeType: blob.type || file.type || 'application/octet-stream',
          documents,
          // offline, a file only in memory could be lost before it is ever sent
          allowMemory: !offline,
        })
      } catch (error) {
        notify.error(
          error,
          offline
            ? `No room in this browser for “${name}”: it cannot be added offline`
            : `Could not add “${name}”`,
        )
        continue
      }
      const { record, kept } = staged
      if (kept === 'memory')
        notify.push(
          `The browser did not store “${name}”: it uploads while this tab is open. Closing the tab before loses it.`,
        )
      created.push(pendingResource(record))
    }
    await refresh()
    runSoon()
    return created
  }

  /**
   * The bytes of the version of a file the user sees, for the base of a replace: from what this
   * tab loaded already, else downloaded. Offline without them, a replace cannot say what it
   * replaces, so it is refused. Null when the server has a newer version than `resource`: a
   * download gets that one, which the user has not seen.
   */
  async function currentBytes(resource: ResourceModel): Promise<Blob | null> {
    const model = loadedModelFile(resource)
    if (model) return new Blob([model])
    const cached = cachedResourceObjectUrl(resource)
    if (cached) {
      try {
        return await objectUrlBlob(await cached)
      } catch (error) {
        console.warn('mkdocseditor: the loaded version of a file is gone, it is downloaded', error)
      }
    }
    let bytes: Blob
    try {
      bytes = await resourceBlob(resource)
    } catch (error) {
      if (!(error instanceof ApiError && error.isNetworkError)) throw error
      console.warn('mkdocseditor: could not download the version of a file to replace', error)
      throw new MessageError(replaceNeedsFile(resource))
    }
    await loadTreeSince(Date.now())
    const now = tree.get(resource.id)
    const changed = now?.type === 'resource' && resourceVersion(now) !== resourceVersion(resource)
    return changed ? null : bytes
  }

  /** Loads the tree as the server has it after `since`. Rejects when that takes too long. */
  async function loadTreeSince(since: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new ApiError('The server did not answer in time', 0)),
        TREE_TIMEOUT_MS,
      )
    })
    const load = async () => {
      // a load that ran already may have asked before: once more then
      for (let i = 0; i < 2 && (tree.loadedFrom ?? 0) < since; i++) await tree.load()
    }
    try {
      await Promise.race([load(), late])
    } catch (error) {
      if (!(error instanceof ApiError && error.isNetworkError)) throw error
      console.warn('mkdocseditor: could not check for a newer version of a file', error)
      throw new MessageError('The connection to the server was lost. Try again.')
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Replaces a file with a new version (`docs/offline-resources.md` section 14): staged like any
   * upload, online too, with the hash of the version it replaces. The file keeps its name, id and
   * links; it shows the new version at once. `changed`: nothing happened, the server has a newer
   * version than `resource`, which the tree shows now.
   */
  async function replace(resource: ResourceModel, file: File): Promise<ReplaceOutcome> {
    // the version it replaces stays here until its hash is known
    const release = holdVersions(resource)
    try {
      return await stageReplace(resource, file)
    } finally {
      release()
    }
  }

  async function stageReplace(resource: ResourceModel, file: File): Promise<ReplaceOutcome> {
    const notify = useNotifyStore()
    if (file.size === 0) {
      notify.error(
        new MessageError(`“${file.name}” is empty: there is nothing to upload.`),
        'Empty file',
      )
      return 'failed'
    }
    const limit = await maxUploadBytes()
    if (limit !== null && file.size > limit) {
      notify.error(
        new MessageError(
          `“${file.name}” is larger than the ${formatSize(limit)} the server takes.`,
        ),
        'File too large',
      )
      return 'failed'
    }
    // a replace not on the server yet is taken over: the server only knows the version before it
    const earlier = stagedReplace(resource.id)
    let base: string
    try {
      if (earlier?.base) base = earlier.base.sha256
      else {
        const bytes = await currentBytes(resource)
        if (!bytes) return 'changed'
        base = await sha256Hex(bytes)
      }
    } catch (error) {
      notify.error(error, `Could not replace “${resource.name}”`)
      return 'failed'
    }
    const offline = serverUnreachable()
    const blob = await shrinkImage(file)
    try {
      const { kept } = await stageFile({
        reservationId: crypto.randomUUID(),
        blob,
        path: resource.path ?? tree.path(resource.id),
        mimeType: blob.type || file.type || resource.mimeType || 'application/octet-stream',
        replace: { replaces: resource.id, base },
        allowMemory: !offline,
      })
      if (kept === 'memory')
        notify.push(
          `The browser did not store the new version of “${resource.name}”: it uploads while this tab is open. Closing the tab before loses it.`,
        )
    } catch (error) {
      notify.error(
        error,
        offline
          ? `No room in this browser for the new version of “${resource.name}”`
          : `Could not replace “${resource.name}”`,
      )
      return 'failed'
    }
    if (earlier) await cancel(earlier.reservationId)
    await refresh()
    runSoon()
    return 'staged'
  }

  /** Why `resource` cannot be replaced now, or undefined. */
  function replaceBlocked(resource: ResourceModel): string | undefined {
    const known =
      !serverUnreachable() ||
      stagedReplace(resource.id) !== undefined ||
      isResourceLoaded(resource) ||
      loadedModelFile(resource) !== undefined
    return known ? undefined : replaceNeedsFile(resource)
  }

  /**
   * The replace of a file the server does not have yet, if any: the file shows its bytes, but a
   * delete or another replace has to name the version before it (its `base`). A refused one
   * counts too: the server never applied it, so its base is still the version there.
   */
  function stagedReplace(resourceId: string): StagedUpload | undefined {
    return records.value.find(
      (r) =>
        r.mode === 'replace' &&
        r.replaces === resourceId &&
        r.base !== undefined &&
        (r.state === 'staged' ||
          r.state === 'registered' ||
          r.state === 'uploading' ||
          r.state === 'rejected'),
    )
  }

  /** "Keep both" (already done) and closing a replace notice: the notice and its bytes go. */
  async function keepBoth(reservationId: string): Promise<void> {
    await closeReplaceNotice(reservationId)
    forgetLocalUrl(reservationId)
    await refresh()
  }

  /**
   * "Use mine in the pages": the version that stayed is replaced with this one, then this copy
   * goes; `copyPages` are the pages the notice showed linking to the copy, when known.
   */
  async function useMine(reservationId: string, copyPages?: string[] | null): Promise<void> {
    try {
      if (!(await useMineInPages(reservationId, copyPages ?? undefined)))
        useNotifyStore().push('This version is not in this browser any more.')
    } catch (error) {
      console.warn('mkdocseditor: could not use the own version in the pages', error)
      useNotifyStore().error(error, 'Could not use your version', () => {
        useMine(reservationId, copyPages).catch((failure: unknown) => {
          console.warn('mkdocseditor: could not read the new files', failure)
        })
      })
    }
    await refresh()
    runSoon()
  }

  /**
   * "Discard mine" after keep-both, and "Delete it again" after a replace brought a deleted file
   * back: this version goes, only while it is still the one there.
   */
  async function deleteOwnVersion(reservationId: string, pages?: string[] | null): Promise<void> {
    const record = replaceNotices.value.find((r) => r.reservationId === reservationId)
    if (!record?.finalId) {
      useNotifyStore().push(
        'This browser does not know which file your version became. Delete it in its folder.',
      )
      return
    }
    // the pages the notice showed, else those of the first look: the user's choice covers them
    await useDeletesStore().queue({
      resourceId: record.finalId,
      path: record.finalPath ?? record.path,
      sha256: record.sha256,
      size: record.size,
      backlinks: pages ?? null,
      confirmFirstLook: pages ? undefined : true,
    })
    await keepBoth(reservationId)
  }

  async function retry(reservationId: string): Promise<void> {
    await retryUpload(reservationId)
    await refresh()
    runSoon()
  }

  /** Gives a file up; its links stay in the pages. */
  async function cancel(reservationId: string): Promise<void> {
    await cancelUpload(reservationId)
    forgetLocalUrl(reservationId)
    await refresh()
  }

  /** The files the server refused whose notice is open, oldest first. */
  const notices = computed(() =>
    records.value.filter((r) => r.state === 'rejected' && !r.dismissed),
  )

  async function dismiss(reservationId: string): Promise<void> {
    await dismissUpload(reservationId)
    await refresh()
  }

  /** Drops the files of other accounts on this server: they are lost for them. */
  async function discardForeign(): Promise<void> {
    await discardUploads(foreign.value)
    await refresh()
  }

  /** Where a file that is not on the server yet stands ("Uploading 40 %"), or '' for others. */
  function label(resource: ResourceModel): string {
    const pending = resource.pending
    return pending
      ? pendingLabel(pending, resource.filesize, sent.value[pending.reservationId])
      : ''
  }

  /** "1 file for another server is waiting", or ''. It goes once that server is used here. */
  const otherServersText = computed(() =>
    otherServers.value.length === 0
      ? ''
      : `${plural(otherServers.value.length, 'file')} for another server ${otherServers.value.length === 1 ? 'is' : 'are'} waiting in this browser.`,
  )

  return {
    records,
    foreign,
    replaceNotices,
    replace,
    keepBoth,
    useMine,
    deleteOwnVersion,
    serverUnreachable,
    stagedReplace,
    replaceBlocked,
    reservations,
    fetchReservations,
    otherServers,
    otherServersText,
    sent,
    label,
    cancelling,
    askCancel: (resource: ResourceModel) => void (cancelling.value = resource),
    start,
    run,
    runSoon,
    stage,
    retry,
    cancel,
    notices,
    dismiss,
    discardForeign,
    refresh,
  }
})
