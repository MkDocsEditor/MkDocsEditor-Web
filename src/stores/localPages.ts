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
  isUnsent,
  localPageText,
  onPages,
  ownPages,
  retryPage,
  setPageContext,
} from '@/sync/localPages'
import type { DiscardOutcome } from '@/sync/localPages'
import { landedElsewhere, pageQueue } from '@/sync/pageQueue'
import type { StagedPage } from '@/sync/pageQueue'
import { sendUnsent } from '@/sync/unsentPages'
import { registerStaged, registerUntilAnswered, reopenGate } from '@/sync/uploads'

/** After a registration that could not reach the server, the next one starts this much later. */
const RETRY_MS = 60_000
/** Pages and folders that got a new reservation id go again at once, this often in a run. */
const MAX_RENEWALS = 5
/** How soon to look again whether an open page sent its text, or was closed before it did. */
const UNSENT_BUSY_MS = 2_000

/** The item of a record, as the tree shows it. */
export function treeItemOf(record: StagedPage): LocalTreeItem {
  return {
    type: record.type,
    id: record.finalId ?? record.reservationId,
    path: (record.state === 'done' ? record.finalPath : undefined) ?? record.path,
    local: {
      reservationId: record.reservationId,
      state: record.state,
      ...(record.reason ? { reason: record.reason } : {}),
      ...(record.message ? { message: record.message } : {}),
    },
  }
}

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
        .map(treeItemOf),
    ),
  )

  /** Pages the server has without the text typed since they were registered. */
  const unsent = computed(() => new Set(records.value.filter(isUnsent).map((r) => r.reservationId)))
  /**
   * Pages with text that is only here: also those the server has already, as the tree shows, while
   * this browser waits for the answer to their registration.
   */
  const incomplete = computed(
    () =>
      new Set([
        ...unsent.value,
        ...records.value
          .filter((r) => r.type === 'document' && r.state !== 'done' && !r.discarded)
          .map((r) => r.reservationId),
      ]),
  )
  let sending = false
  let sendTimer: ReturnType<typeof setTimeout> | undefined
  /** The pages of the last attempt: another one does not wait for its timer. */
  let tried: ReadonlySet<string> = new Set()

  /** Sends the text of closed pages in `unsent`; `now` also when a later attempt is planned. */
  function sendLaterText(now = false): void {
    if (!started || sending || unsent.value.size === 0) return
    if (sendTimer !== undefined && !now && [...unsent.value].every((id) => tried.has(id))) return
    // the connection coming back calls again
    if (!navigator.onLine || useLiveStore().connectionLost) return
    clearTimeout(sendTimer)
    sendTimer = undefined
    sending = true
    tried = unsent.value
    void sendUnsent()
      .catch((error: unknown) => {
        console.warn('mkdocseditor: could not send the text of new pages', error)
        return 'failed' as const
      })
      .then((left) => {
        sending = false
        if (left !== 'none')
          sendTimer = setTimeout(
            () => {
              sendTimer = undefined
              sendLaterText()
            },
            left === 'busy' ? UNSENT_BUSY_MS : RETRY_MS,
          )
        return refresh()
      })
      .catch((error: unknown) => console.warn('mkdocseditor: could not read the new pages', error))
  }

  async function refresh(): Promise<void> {
    records.value = (await ownPages()).sort((a, b) => a.createdAt - b.createdAt)
    sendLaterText()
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
    window.addEventListener('online', () => {
      void run()
      sendLaterText(true)
    })
    // the live connection is back, or another account signed in
    watch(
      () => [useLiveStore().connectionLost, useAuthStore().user?.id] as const,
      ([lost]) => {
        if (lost) return void refresh()
        void run()
        sendLaterText(true)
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
    const created = await createLocalPage(
      path,
      undefined,
      // offline, a page only in memory could be lost before it is ever sent
      !useUploadsStore().serverUnreachable(),
    )
    if (created.memoryTab)
      useNotifyStore().push(
        `The browser did not store the page “${name}”: it is only kept while this tab is open, until the server has it.`,
      )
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
    const outcome = await discardPage(id, registerUntilAnswered)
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
    incomplete,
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
