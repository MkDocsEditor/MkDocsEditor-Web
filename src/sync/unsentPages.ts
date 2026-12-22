/**
 * Text typed into a page of this browser while the server adopted it (`localPages.ts`): the server
 * has the page, but not that text. An open page sends it itself. For a closed one, a session in the
 * background does, or the text would wait here until someone opens the page in this browser again.
 */
import { watch } from 'vue'

import { ApiError, useApi } from '@/api'

import { localCopies } from './localCopies'
import { applyStoredAnswer, copySynced, unsentPages } from './localPages'
import type { OfflineStore } from './offlineStore'
import { pageQueue } from './pageQueue'
import type { StagedPage } from './pageQueue'
import type { DocumentSession } from './session'

import { createDocumentSession } from '.'

/** How long a session in the background may take to sync a page. */
const SYNC_TIMEOUT_MS = 20_000
/** How often, and how many times, to look whether a closed session wrote its copy. */
const CLOSING_MS = 100
const CLOSING_ROUNDS = 20

/**
 * What is left: nothing, pages open in a session (`busy`, which sends them itself), or pages that
 * could not be sent now (`failed`).
 */
export type Unsent = 'none' | 'busy' | 'failed'

/** Sends what the closed pages of the current account still have to send, one after the other. */
export async function sendUnsent(
  store: OfflineStore = localCopies().store,
  openSession: (id: string) => DocumentSession = createDocumentSession,
): Promise<Unsent> {
  let left: Unsent = 'none'
  for (const record of await unsentPages()) {
    let result: Unsent
    try {
      result = await send(record, store, openSession)
    } catch (error) {
      console.warn(`mkdocseditor: could not send the text of ${record.path}`, error)
      result = 'failed'
    }
    if (result === 'busy' || (result === 'failed' && left === 'none')) left = result
  }
  return left
}

async function send(
  record: StagedPage,
  store: OfflineStore,
  openSession: (id: string) => DocumentSession,
): Promise<Unsent> {
  const id = record.reservationId
  if (!record.applied && !(await applyStoredAnswer(record, store))) return 'busy'
  const before = await settled(id, store)
  if (before !== false) return before === null ? 'busy' : 'none'
  await syncOnce(openSession(id))
  // the session writes its copy once more while it closes
  for (let i = 0; i < CLOSING_ROUNDS; i++) {
    const after = await settled(id, store)
    if (after === true) return 'none'
    if (after === false) break
    await new Promise((resolve) => setTimeout(resolve, CLOSING_MS))
  }
  return (await rejectDeleted(id)) ? 'none' : 'failed'
}

/**
 * Whether the server has all of the closed page `id`, whose record then says so. Null while a
 * session has the page.
 */
async function settled(id: string, store: OfflineStore): Promise<boolean | null> {
  const release = await store.claim(id)
  if (!release) return null
  try {
    const copy = await store.get(id, true)
    if (copy && !(await copySynced(copy))) return false
    await pageQueue().patch(id, (r) => (r.unsent ? { unsent: undefined } : null))
    return true
  } finally {
    release()
  }
}

/** Waits until the session synced its page, or cannot do it now, then closes it. */
function syncOnce(session: DocumentSession): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      stop()
      globalThis.removeEventListener?.('offline', finish)
      session.close()
      resolve()
    }
    const timer = setTimeout(finish, SYNC_TIMEOUT_MS)
    const stop = watch(session.status, ({ connection, unsynced }) => {
      // `offline` says nothing: a session with a stored copy is that until it is connected
      if (connection === 'closed' || (connection === 'online' && !unsynced)) finish()
    })
    globalThis.addEventListener?.('offline', finish)
  })
}

/**
 * The page was deleted on the server, which never had the later text: it becomes a refused page,
 * whose notice offers to create it again or to save its text. False when the server has it.
 */
async function rejectDeleted(id: string): Promise<boolean> {
  try {
    await useApi().getDocument(id)
    return false
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404 || error.movedTo) {
      console.warn(`mkdocseditor: could not ask for the page ${id}`, error)
      return false
    }
  }
  await pageQueue().patch(id, (r) =>
    r.state === 'done'
      ? {
          state: 'rejected',
          reason: 'page-deleted',
          message: undefined,
          path: r.finalPath ?? r.path,
          finalPath: undefined,
          finalId: undefined,
          epoch: undefined,
          heads: undefined,
          renamed: undefined,
          applied: undefined,
          unsent: undefined,
          dismissed: undefined,
          doneAt: undefined,
        }
      : null,
  )
  return true
}
