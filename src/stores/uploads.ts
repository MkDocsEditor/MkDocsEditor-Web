import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'

import { useAuthApi } from '@/api'
import type { ReservationDocument, ResourceModel } from '@/api'
import { formatSize } from '@/services/icons'
import { pendingLabel } from '@/services/pendingUploads'
import { encodeSegment } from '@/services/linkPath'
import { plural } from '@/services/names'
import { seedResourceUrl, setLocalBytes } from '@/services/resourceUrls'
import { sanitizeFileName, shrinkImage, stagedName } from '@/services/upload'
import { useAuthStore } from '@/stores/auth'
import { useNotifyStore } from '@/stores/notify'
import { useTransfersStore } from '@/stores/transfers'
import type { TransferHandle } from '@/stores/transfers'
import { useTreeStore } from '@/stores/tree'
import { sameOwner, uploadQueue } from '@/sync/uploadQueue'
import type { StagedUpload } from '@/sync/uploadQueue'
import {
  cancelUpload,
  currentOwner,
  onUploads,
  reopenGate,
  retryUpload,
  runUploads,
  stageFile,
  stagedBlob,
} from '@/sync/uploads'

/** After a failed run, the next one starts this much later (and on `online`). */
const RETRY_MS = 60_000

/** Who inserts the link to the new files: the session of a page. */
export interface LinkSource {
  documentId: string
  actorId: string
  epoch: string
  /** The path of the page. */
  path: string
}

/** The file of a record, as the tree shows it until the server has it. */
export function pendingResource(record: StagedUpload): ResourceModel {
  const path = record.finalPath ?? record.path
  return {
    type: 'resource',
    id: record.finalId ?? `staged:${record.reservationId}`,
    name: path.split('/').pop() ?? path,
    path,
    filesize: record.size,
    modtime: new Date(record.createdAt).toISOString(),
    mimeType: record.mimeType,
    pending: {
      reservationId: record.reservationId,
      state: record.state === 'done' ? 'uploading' : record.state,
      received: record.received,
      reason: record.reason,
      message: record.message,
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
  /** Files of other accounts (or other servers) waiting in this browser: only counted. */
  const foreign = shallowRef<StagedUpload[]>([])
  /** Bytes sent of the files under way, by reservation id. */
  const sent = ref<Record<string, number>>({})
  let started = false
  let running: Promise<void> | null = null
  let again = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let maxBytes: Promise<number | null> | null = null
  /** The file whose upload the user wants to give up: the confirmation shows while set. */
  const cancelling = ref<ResourceModel | null>(null)
  /** Whether the confirmation for dropping the files of other accounts shows. */
  const discarding = ref(false)

  const resources = computed(() => records.value.map(pendingResource))
  watch(resources, (next) => tree.setPending(next))

  async function refresh(): Promise<void> {
    const owner = currentOwner()
    const all = (await uploadQueue().all()).filter((r) => r.state !== 'done')
    records.value = all
      .filter((r) => sameOwner(r.owner, owner))
      .sort((a, b) => a.createdAt - b.createdAt)
    foreign.value = all.filter((r) => !sameOwner(r.owner, owner))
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
    uploadQueue().onChange(() => void refresh())
    onUploads({
      done(record, resource) {
        // the preview switches to the server's file without downloading it again
        if (resource)
          void stagedBlob(record).then((blob) => blob && seedResourceUrl(resource, blob))
        void tree.load().catch((error: unknown) => {
          console.warn('mkdocseditor: could not load the tree after an upload', error)
        })
      },
    })
    window.addEventListener('online', () => void run())
    // another account: its files, and the gate asks the server again
    watch(
      () => useAuthStore().user?.id,
      () => {
        reopenGate()
        void refresh().then(run)
      },
    )
    void refresh().then(run)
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
        await refresh()
        if (!records.value.some((r) => r.state !== 'rejected')) return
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
          }),
        )
        sent.value = {}
        await refresh()
        if (outcome === 'failed' || outcome === 'offline')
          retryTimer = setTimeout(() => void run(), RETRY_MS)
      } while (again)
    })().finally(() => (running = null))
    return running
  }

  /** The largest file the server takes, when it said so; null offline or without a limit. */
  function maxUploadBytes(): Promise<number | null> {
    maxBytes ??= useAuthApi()
      .serverInfo()
      .then((info) => info.maxUploadBytes ?? null)
      .catch((error: unknown) => {
        maxBytes = null
        console.warn('mkdocseditor: no server info for the upload limit', error)
        return null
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
    const offline = typeof navigator !== 'undefined' && !navigator.onLine
    const limit = await maxUploadBytes()
    const notify = useNotifyStore()
    const created: ResourceModel[] = []
    for (const file of files) {
      const reservationId = crypto.randomUUID()
      const blob = await shrinkImage(file)
      if (limit !== null && blob.size > limit) {
        notify.error(
          new Error(`“${file.name}” is larger than the ${formatSize(limit)} the server takes.`),
          'File too large',
        )
        continue
      }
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
              epoch: link.epoch,
              actorId: link.actorId,
              path: link.path,
              ...(sameFolder ? { destination: encodeSegment(name) } : {}),
            },
          ]
        : []
      const { record, kept } = await stageFile({
        reservationId,
        blob,
        path,
        mimeType: blob.type || file.type || 'application/octet-stream',
        documents,
      })
      if (kept === 'memory')
        notify.push(
          `The browser did not store “${name}”: it uploads while this tab is open. Closing the tab before loses it.`,
        )
      created.push(pendingResource(record))
    }
    await refresh()
    void run()
    return created
  }

  async function retry(reservationId: string): Promise<void> {
    await retryUpload(reservationId)
    await refresh()
    void run()
  }

  /** Gives a file up; its links stay in the pages. */
  async function cancel(reservationId: string): Promise<void> {
    await cancelUpload(reservationId)
    await refresh()
  }

  /** Drops the files of other accounts: they are lost for them. */
  async function discardForeign(): Promise<void> {
    const queue = uploadQueue()
    for (const record of foreign.value) {
      await queue.delete(record.reservationId)
      await queue.dropBlobIfUnused(record.sha256)
    }
    await refresh()
  }

  /** Where a file that is not on the server yet stands ("Uploading 40 %"), or '' for others. */
  function label(resource: ResourceModel): string {
    const pending = resource.pending
    return pending
      ? pendingLabel(pending, resource.filesize, sent.value[pending.reservationId])
      : ''
  }

  /** "2 files of another account are waiting", or ''. */
  const foreignText = computed(() =>
    foreign.value.length === 0
      ? ''
      : `${plural(foreign.value.length, 'file')} of another account ${foreign.value.length === 1 ? 'is' : 'are'} waiting in this browser.`,
  )

  return {
    records,
    foreign,
    foreignText,
    sent,
    label,
    cancelling,
    askCancel: (resource: ResourceModel) => void (cancelling.value = resource),
    discarding,
    start,
    run,
    stage,
    retry,
    cancel,
    discardForeign,
    refresh,
  }
})
