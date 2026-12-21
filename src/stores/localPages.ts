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
import { downloadText } from '@/services/clipboard'
import {
  cleanUpPages,
  createLocalFolder,
  createLocalPage,
  discardPage,
  localPageText,
  onPages,
  ownPages,
  retryPage,
  setPageContext,
} from '@/sync/localPages'
import type { DiscardOutcome } from '@/sync/localPages'
import { landedElsewhere, pageQueue } from '@/sync/pageQueue'
import type { StagedPage } from '@/sync/pageQueue'
import { registerStaged, reopenGate } from '@/sync/uploads'

/** After a registration that could not reach the server, the next one starts this much later. */
const RETRY_MS = 60_000
/** Pages and folders that got a new reservation id go again at once, this often in a run. */
const MAX_RENEWALS = 5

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
  const notices = computed(() =>
    records.value.filter((r) => r.state === 'rejected' && !r.dismissed),
  )

  /** Pages the server created under another name, because theirs was taken. */
  const keptBoth = computed(() => records.value.filter((r) => landedElsewhere(r) && !r.dismissed))

  watch([records, () => tree.loadedFrom], ([next, loadedFrom]) =>
    tree.setLocal(
      next
        .filter((r) => !r.discarded)
        // the server's tree has them, or they moved or went since
        .filter((r) => r.state !== 'done' || (loadedFrom ?? 0) < (r.doneAt ?? 0))
        .map((r): LocalTreeItem => ({
          type: r.type,
          id: r.finalId ?? r.reservationId,
          path: (r.state === 'done' ? r.finalPath : undefined) ?? r.path,
          local: {
            reservationId: r.reservationId,
            state: r.state,
            ...(r.reason ? { reason: r.reason } : {}),
            ...(r.message ? { message: r.message } : {}),
          },
        })),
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
    const staged = () => records.value.filter((r) => r.state === 'staged' && !r.discarded)
    running = (async () => {
      let renewals = 0
      do {
        again = false
        await refresh()
        const before = new Set(staged().map((r) => r.reservationId))
        if (before.size === 0) return
        try {
          await registerStaged()
        } catch (error) {
          if (!(error instanceof ApiError && error.isNetworkError))
            console.warn('mkdocseditor: registering the new pages failed', error)
        }
        await refresh()
        const left = staged()
        if (left.some((r) => !before.has(r.reservationId)) && ++renewals <= MAX_RENEWALS)
          again = true
        else if (left.length > 0) {
          clearTimeout(retryTimer)
          retryTimer = setTimeout(() => void run(), RETRY_MS)
        }
        // files that waited for these pages go now
        void useUploadsStore().run()
      } while (again)
    })().finally(() => (running = null))
    return running
  }

  /** Loads the tree until it is one the server sent after it created `created`. */
  async function loadTreeWith(created: StagedPage): Promise<void> {
    // a load that was running already may have started before
    for (let i = 0; i < 2 && (tree.loadedFrom ?? 0) < (created.doneAt ?? 0); i++) await tree.load()
  }

  /** Folders that got a new id before the server had them, for routes that name the old one. */
  const renewedIds = shallowRef<ReadonlyMap<string, string>>(new Map())

  /** The id a route should name instead of `id`: of a folder joined or registered anew. */
  function currentId(id: string): string {
    const renewed = renewedIds.value.get(id)
    if (renewed !== undefined) return currentId(renewed)
    return record(id)?.finalId ?? id
  }

  /** Starts watching the queue and registering; once, when the wiki is shown. */
  function start(): void {
    if (started) return
    started = true
    pageQueue().onChange(() => void refresh())
    setPageContext({
      pathOf: (id) => tree.path(id) || undefined,
      connectionLost: () => useLiveStore().connectionLost,
    })
    onPages({
      done: (created) => {
        void refresh()
          .then(() => loadTreeWith(created))
          .catch((error: unknown) => {
            console.warn('mkdocseditor: could not load the tree after a new page', error)
          })
      },
      renewed: (oldId, newId) => {
        renewedIds.value = new Map(renewedIds.value).set(oldId, newId)
        usePagesStore().moved(oldId, newId)
        // an open page gets its new id from its session, maybe long after the registration
        if (!running) void run()
      },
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
    // shown at once; the cleanup may wait for copies
    void refresh()
      .then(() => cleanUpPages())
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
    reopenGate()
    await refresh()
    void run()
    return created.reservationId
  }

  /** Creates a folder in the folder `parentPath` here. Resolves with its id. */
  async function createFolder(parentPath: string, name: string): Promise<string> {
    const path = parentPath ? `${parentPath}/${name}` : name
    const created = await createLocalFolder(path)
    reopenGate()
    await refresh()
    void run()
    return created.reservationId
  }

  /** "Try again", or "Create again" for a page the server deleted since it was registered. */
  async function retry(id: string): Promise<void> {
    await retryPage(id)
    reopenGate()
    await refresh()
    void run()
  }

  /** Saves the text of a refused page as a file. */
  async function saveAsFile(record: StagedPage): Promise<void> {
    const text = await localPageText(record.reservationId)
    if (text === null) {
      useNotifyStore().error(new Error('The page is not in this browser any more.'))
      return
    }
    downloadText(record.path.split('/').pop() ?? record.path, text)
  }

  /**
   * Closes a notice: a refused page or folder stays in the tree until discarded, and one that
   * got another name keeps it.
   */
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
    keptBoth,
    record,
    currentId,
    saveAsFile,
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
