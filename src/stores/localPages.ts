import { defineStore } from 'pinia'
import { computed, shallowRef, watch } from 'vue'

import { ApiError } from '@/api'
import { newPageText } from '@/markdown/frontMatter'
import type { LocalTreeItem } from '@/services/treeIndex'
import { useAuthStore } from '@/stores/auth'
import { useLiveStore } from '@/stores/live'
import { useNotifyStore } from '@/stores/notify'
import { usePagesStore } from '@/stores/pages'
import { useTreeStore } from '@/stores/tree'
import { useUploadsStore } from '@/stores/uploads'
import {
  cleanUpPages,
  createLocalFolder,
  createLocalPage,
  discardPage,
  onPages,
  ownPages,
  retryPage,
} from '@/sync/localPages'
import type { DiscardOutcome } from '@/sync/localPages'
import { pageQueue } from '@/sync/pageQueue'
import type { StagedPage } from '@/sync/pageQueue'
import { registerStaged } from '@/sync/uploads'

/** After a registration that could not reach the server, the next one starts this much later. */
const RETRY_MS = 60_000

/**
 * Pages and folders created in this browser (`docs/offline-resources.md` of the backend,
 * section 7, with the ids of `docs/stable-ids.md` section 7): "New page…" and "New folder…" create
 * them here, online too, under their reservation id, and they show in the tree at once. They are
 * registered right away, and again whenever the server can be reached; refused ones keep a notice.
 */
export const useLocalPagesStore = defineStore('localPages', () => {
  const tree = useTreeStore()
  const records = shallowRef<StagedPage[]>([])
  let started = false
  let running: Promise<void> | null = null
  let again = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  /** Refused pages and folders whose notice is not closed. */
  const notices = computed(() => records.value.filter((r) => r.state === 'rejected' && !r.dismissed))

  watch(records, (next) =>
    tree.setLocal(
      next
        .filter((r) => !r.discarded)
        .map(
          (r): LocalTreeItem => ({
            type: r.type,
            id: r.finalId ?? r.reservationId,
            path: (r.state === 'done' ? r.finalPath : undefined) ?? r.path,
            local: {
              reservationId: r.reservationId,
              state: r.state,
              ...(r.reason ? { reason: r.reason } : {}),
              ...(r.message ? { message: r.message } : {}),
            },
          }),
        ),
    ),
  )

  async function refresh(): Promise<void> {
    records.value = (await ownPages()).sort((a, b) => a.createdAt - b.createdAt)
  }

  /** The record of a page or folder of this browser, by its id. */
  function record(id: string): StagedPage | undefined {
    return records.value.find((r) => r.reservationId === id || r.finalId === id)
  }

  /** Registers what is staged; a call while it runs makes it run once more. */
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
        if (!records.value.some((r) => r.state === 'staged')) return
        try {
          await registerStaged()
        } catch (error) {
          if (!(error instanceof ApiError && error.isNetworkError))
            console.warn('mkdocseditor: registering the new pages failed', error)
          retryTimer = setTimeout(() => void run(), RETRY_MS)
        }
        await refresh()
        // files that waited for these pages go now
        void useUploadsStore().run()
      } while (again)
    })().finally(() => (running = null))
    return running
  }

  /** Starts watching the queue and registering; once, when the wiki is shown. */
  function start(): void {
    if (started) return
    started = true
    pageQueue().onChange(() => void refresh())
    onPages({
      done: () => {
        void tree
          .load()
          .catch((error: unknown) => {
            console.warn('mkdocseditor: could not load the tree after a new page', error)
          })
          .then(refresh)
      },
      renewed: (oldId, newId) => usePagesStore().moved(oldId, newId),
    })
    window.addEventListener('online', () => void run())
    // the live connection is back, or another account signed in
    watch(
      () => [useLiveStore().connectionLost, useAuthStore().user?.id] as const,
      ([lost]) => {
        if (!lost) void run()
        else void refresh()
      },
    )
    void cleanUpPages()
      .catch((error: unknown) => console.warn('mkdocseditor: could not clean up new pages', error))
      .then(refresh)
      .then(run)
  }

  /**
   * Creates a page in the folder `parentPath` here, with the page template; it is registered at
   * once when the server can be reached. Resolves with its id.
   */
  async function createPage(parentPath: string, name: string): Promise<string> {
    const path = parentPath ? `${parentPath}/${name}.md` : `${name}.md`
    const created = await createLocalPage(path)
    usePagesStore().edited(created.reservationId, newPageText(path))
    await refresh()
    void run()
    return created.reservationId
  }

  /** Creates a folder in the folder `parentPath` here. Resolves with its id. */
  async function createFolder(parentPath: string, name: string): Promise<string> {
    const path = parentPath ? `${parentPath}/${name}` : name
    const created = await createLocalFolder(path)
    await refresh()
    void run()
    return created.reservationId
  }

  /** "Try again", or "Create again" for a page the server deleted since it was registered. */
  async function retry(id: string): Promise<void> {
    await retryPage(id)
    await refresh()
    void run()
  }

  /** Closes the notice of a refused page or folder; it stays in the tree until discarded. */
  async function dismiss(id: string): Promise<void> {
    await pageQueue().patch(id, { dismissed: true })
    await refresh()
  }

  /**
   * Discards a page or folder the server does not have. Rejects when its registration was sent
   * and the server cannot be asked whether it has it.
   */
  async function discard(id: string): Promise<DiscardOutcome> {
    const outcome = await discardPage(id, () => registerStaged())
    await refresh()
    if (outcome.kind === 'exists') {
      const where = outcome.record.finalPath ?? outcome.record.path
      useNotifyStore().success(`It is already on the server as ${where}`)
    }
    return outcome
  }

  return {
    records,
    notices,
    record,
    start,
    run,
    refresh,
    createPage,
    createFolder,
    retry,
    dismiss,
    discard,
  }
})
