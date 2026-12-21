import { defineStore } from 'pinia'
import { computed, shallowRef, watch } from 'vue'

import { useAuthStore } from '@/stores/auth'
import { useLiveStore } from '@/stores/live'
import { useNotifyStore } from '@/stores/notify'
import { useTreeStore } from '@/stores/tree'
import {
  deleteAnyway,
  deleteQueue,
  deleteRunnerFree,
  dropDelete,
  ownDeletes,
  queueDelete,
  runDeletes,
} from '@/sync/deletes'
import type { QueuedDelete } from '@/sync/deletes'

/** After a run that could not reach the server, the next one starts this much later (and on `online`). */
const RETRY_MS = 60_000

/**
 * Files deleted while the server could not be reached (`docs/offline-resources.md` of the backend,
 * section 14). They leave the tree at once and are deleted on the server once it can be reached,
 * only while they still have the version the user saw and no more pages link to them; otherwise
 * they come back with a notice.
 */
export const useDeletesStore = defineStore('deletes', () => {
  const tree = useTreeStore()
  const records = shallowRef<QueuedDelete[]>([])
  let started = false
  let running: Promise<void> | null = null
  let again = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  /** The deletes that stayed or the server refused, for their notices. */
  const notices = computed(() => records.value.filter((r) => r.state !== 'queued'))

  watch(records, (next) =>
    tree.setHidden(
      next.filter((r) => r.state === 'queued').map((r) => ({ id: r.resourceId, path: r.path })),
    ),
  )

  async function refresh(): Promise<void> {
    records.value = (await ownDeletes()).sort((a, b) => a.createdAt - b.createdAt)
  }

  /** `refresh` for listeners: a failure is logged, the next change tries again. */
  function refreshSoon(): void {
    refresh().catch((error: unknown) => {
      console.warn('mkdocseditor: could not read the queued deletes', error)
    })
  }

  /** Sends what is queued; a call while it runs makes it run once more. */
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
        if (!records.value.some((r) => r.state === 'queued')) return
        const { deleted, outcome } = await runDeletes()
        await refresh()
        if (deleted > 0)
          await tree.load().catch((error: unknown) => {
            console.warn('mkdocseditor: could not load the tree after a delete', error)
          })
        if (outcome === 'offline' || outcome === 'failed')
          retryTimer = setTimeout(() => void run(), RETRY_MS)
        // another tab sends: once it is done, whatever is left goes from here
        if (outcome === 'busy') void deleteRunnerFree().then(() => run())
      } while (again)
    })().finally(() => (running = null))
    return running
  }

  /** Starts watching the queue and sending; once, when the wiki is shown. */
  function start(): void {
    if (started) return
    started = true
    deleteQueue().onChange(refreshSoon)
    window.addEventListener('online', () => void run())
    // the live connection is back, or another account signed in
    watch(
      () => [useLiveStore().connectionLost, useAuthStore().user?.id] as const,
      ([lost]) => {
        if (!lost) void run()
        else refreshSoon()
      },
    )
    refresh()
      .then(run)
      .catch((error: unknown) => {
        console.warn('mkdocseditor: could not send the deletes', error)
        useNotifyStore().error(error, 'Could not send the deleted files', () => void run())
      })
  }

  /** Queues the delete of a file; it leaves the tree at once. */
  async function queue(file: Parameters<typeof queueDelete>[0]): Promise<void> {
    await queueDelete(file)
    await refresh()
    void run()
  }

  /**
   * "Delete anyway" for a file that stayed, and "Try again" for a delete the server refused: queued
   * again, and sent by the runner, under its lock and with its retries.
   */
  async function deleteNow(key: string): Promise<void> {
    try {
      await deleteAnyway(key)
    } catch (error) {
      useNotifyStore().error(error, 'Delete failed', () => void deleteNow(key))
    }
    await refresh()
    await run()
  }

  /** Keeps the file: the delete is given up and its notice goes. */
  async function keep(key: string): Promise<void> {
    await dropDelete(key)
    await refresh()
  }

  return { records, notices, start, run, queue, deleteNow, keep }
})
