import { defineStore } from 'pinia'
import { computed, shallowRef, watch } from 'vue'

import { ApiError } from '@/api'
import { newPageText } from '@/markdown/frontMatter'
import { MessageError } from '@/services/messageError'
import type { LocalTreeItem } from '@/services/treeIndex'
import { useAuthStore } from '@/stores/auth'
import { useLiveStore } from '@/stores/live'
import { useNotifyStore } from '@/stores/notify'
import { usePagesStore } from '@/stores/pages'
import { useTreeStore } from '@/stores/tree'
import { useUploadsStore } from '@/stores/uploads'
import { downloadText } from '@/services/clipboard'
import {
  NAME_REASONS,
  cleanUpPages,
  createLocalFolder,
  createLocalPage,
  discardForeignPages,
  discardPage,
  foreignPages,
  isUnsent,
  localPageText,
  onPages,
  ownPages,
  renamePage,
  retryPage,
  reviveRestored,
  setPageContext,
} from '@/sync/localPages'
import type { DiscardOutcome } from '@/sync/localPages'
import { landedElsewhere, pageQueue } from '@/sync/pageQueue'
import type { StagedPage } from '@/sync/pageQueue'
import { retryStuck, sendUnsent, unsentDueIn } from '@/sync/unsentPages'
import { registerStaged, registerUntilAnswered, reopenGate } from '@/sync/uploads'

/** After a registration that could not reach the server, the next one starts this much later. */
const RETRY_MS = 60_000
/** Pages and folders that got a new reservation id go again at once, this often in a run. */
const MAX_RENEWALS = 5

/** The name of an item of this browser, as it is on the server or as it was asked for. */
export function nameOf(record: StagedPage): string {
  const path = record.finalPath ?? record.path
  return (path.split('/').pop() ?? path).replace(/\.md$/i, '')
}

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
  /** Pages and folders of other accounts waiting in this browser: only counted. */
  const foreign = shallowRef<StagedPage[]>([])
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

  /**
   * Pages the server had deleted that are back in its tree, restored under their id: they are
   * registered again, which answers with the page that is there, and later text goes to it.
   */
  watch([() => tree.loadedFrom, records], ([loadedFrom, all]) => {
    const back = all.filter(
      (r) =>
        r.type === 'document' &&
        r.state === 'rejected' &&
        r.reason === 'page-deleted' &&
        !r.discarded &&
        // a tree from before the refusal still has the page
        (loadedFrom ?? 0) > r.updatedAt &&
        tree.onServer(r.reservationId),
    )
    if (back.length === 0) return
    void Promise.all(back.map((r) => reviveRestored(r.reservationId)))
      .then(run)
      .catch((error: unknown) =>
        console.warn('mkdocseditor: could not register a restored page again', error),
      )
  })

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
  /** Pages whose latest text the server will not take, with their notice open. */
  const stuck = computed(() => records.value.filter((r) => r.unsent && r.stuck && !r.stuckClosed))

  let sending = false
  let sendTimer: ReturnType<typeof setTimeout> | undefined

  /** Sends the text of closed pages that is due; `now` also what is planned for later. */
  function sendLaterText(now = false): void {
    if (!started || sending) return
    clearTimeout(sendTimer)
    const wait = unsentDueIn(records.value)
    // the connection coming back calls again
    if (wait === null || !navigator.onLine || useLiveStore().connectionLost) return
    if (wait > 0 && !now) {
      sendTimer = setTimeout(() => sendLaterText(), wait)
      return
    }
    sending = true
    void sendUnsent({
      now,
      onKept: (record) =>
        useNotifyStore().push(
          `The server did not take the latest text of “${nameOf(record)}”. It is kept in this browser: open the page, under “Kept copies”.`,
          'warning',
        ),
    })
      .catch((error: unknown) => {
        console.warn('mkdocseditor: could not send the text of new pages', error)
      })
      .finally(() => (sending = false))
      .then(refresh)
      .catch((error: unknown) => console.warn('mkdocseditor: could not read the new pages', error))
  }

  async function refresh(): Promise<void> {
    records.value = (await ownPages()).sort((a, b) => a.createdAt - b.createdAt)
    foreign.value = await foreignPages()
    sendLaterText()
  }

  /** The record of a page or folder of this browser, by its id. */
  function record(id: string): StagedPage | undefined {
    return records.value.find((r) => r.reservationId === id || r.finalId === id)
  }

  /** `run` for timers and listeners: a failure is logged, the next event tries again. */
  function runSoon(): void {
    run().catch((error: unknown) => {
      console.warn('mkdocseditor: could not register the new pages', error)
    })
  }

  /** `refresh` for listeners: a failure is logged, the next change tries again. */
  function refreshSoon(): void {
    refresh().catch((error: unknown) => {
      console.warn('mkdocseditor: could not read the new pages', error)
    })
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
          retryTimer = setTimeout(runSoon, RETRY_MS)
        }
        // files that waited for these pages go now
        useUploadsStore().runSoon()
      } while (again)
    })().finally(() => (running = null))
    return running
  }

  /** Loads the tree until it is one the server sent after it created `created`. */
  async function loadTreeWith(created: StagedPage): Promise<void> {
    // a load that was running already may have started before
    for (let i = 0; i < 2 && (tree.loadedFrom ?? 0) < (created.doneAt ?? 0); i++) await tree.load()
  }

  /**
   * The id a route should name instead of `id`: of a folder that joined another one, or of a page
   * or folder that got a new id since, in this tab or another one.
   */
  function currentId(id: string): string {
    const found = record(id) ?? records.value.find((r) => r.formerIds?.includes(id))
    return found?.finalId ?? found?.reservationId ?? id
  }

  /** Starts watching the queue and registering; once, when the wiki is shown. */
  function start(): void {
    if (started) return
    started = true
    pageQueue().onChange(refreshSoon)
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
        usePagesStore().moved(oldId, newId)
        // an open page gets its new id from its session, maybe long after the registration
        if (!running) runSoon()
      },
    })
    window.addEventListener('online', () => {
      runSoon()
      sendLaterText(true)
    })
    // the live connection is back, or another account signed in
    watch(
      () => [useLiveStore().connectionLost, useAuthStore().user?.id] as const,
      ([lost]) => {
        if (lost) return refreshSoon()
        runSoon()
        sendLaterText(true)
      },
    )
    // shown at once; the cleanup may wait for copies
    void refresh()
      .then(() => cleanUpPages())
      .catch((error: unknown) => console.warn('mkdocseditor: could not clean up new pages', error))
      .then(refresh)
      .then(run)
      .catch((error: unknown) => {
        console.warn('mkdocseditor: could not register the new pages', error)
      })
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
    runSoon()
    return created.reservationId
  }

  /** Creates a folder in the folder `parentPath` here. Resolves with its id. */
  async function createFolder(parentPath: string, name: string): Promise<string> {
    const path = parentPath ? `${parentPath}/${name}` : name
    const created = await createLocalFolder(path)
    reopenGate()
    await refresh()
    runSoon()
    return created.reservationId
  }

  /** "Try again", or "Create again" for a page the server deleted since it was registered. */
  async function retry(id: string): Promise<void> {
    await retryPage(id)
    reopenGate()
    await refresh()
    runSoon()
  }

  /** Whether another name can help a refused page or folder. */
  function canRename(refused: { state: string; reason?: string }): boolean {
    return refused.state === 'rejected' && NAME_REASONS.includes(refused.reason ?? '')
  }

  /** Gives a page or folder the server refused for its name another one, and registers it again. */
  async function rename(id: string, name: string): Promise<void> {
    await renamePage(id, name)
    reopenGate()
    await refresh()
    runSoon()
    // files in a renamed folder
    await useUploadsStore().refresh()
  }

  /** Drops the pages and folders other accounts left in this browser. */
  async function discardForeign(): Promise<void> {
    await discardForeignPages(foreign.value)
    await refresh()
  }

  /** "Try again" for a page whose latest text the server did not take. */
  async function sendStuck(id: string): Promise<void> {
    await retryStuck(id)
    await refresh()
  }

  /** Closes the notice of such a page: it stays marked, and its text in this browser. */
  async function closeStuck(id: string): Promise<void> {
    await pageQueue().patch(id, { stuckClosed: true })
    await refresh()
  }

  /** Saves the text of a refused page, or of one the server lacks the latest text of, as a file. */
  async function saveAsFile(record: StagedPage): Promise<void> {
    let text: string | null
    try {
      text = await localPageText(record.reservationId)
    } catch (error) {
      console.warn(`mkdocseditor: could not read the new page ${record.reservationId}`, error)
      useNotifyStore().error(new Error('This browser cannot read the text of the page now.'))
      return
    }
    if (text === null) {
      useNotifyStore().error(new MessageError('The page is not in this browser any more.'))
      return
    }
    downloadText(`${nameOf(record)}.md`, text)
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
    foreign,
    discardForeign,
    canRename,
    rename,
    notices,
    keptBoth,
    incomplete,
    stuck,
    sendStuck,
    closeStuck,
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
