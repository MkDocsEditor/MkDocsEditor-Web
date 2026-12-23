/**
 * Text typed into a page of this browser while the server adopted it (`localPages.ts`): the server
 * has the page, but not that text. An open page sends it itself. For a closed one, a session in the
 * background does, or the text would wait here until someone opens the page in this browser again.
 */
import { watch } from 'vue'

import { ApiError, useApi } from '@/api'

import { localCopies } from './localCopies'
import { backgroundStarted } from './backgroundSessions'
import { applyStoredAnswer, copySynced, inOtherTab, isUnsent, ownPages } from './localPages'
import type { OfflineStore } from './offlineStore'
import { SENT, pageQueue } from './pageQueue'
import type { StagedPage } from './pageQueue'
import type { DocumentSession, SessionStatus } from './session'

import { createDocumentSession } from '.'

/** How long a session in the background may take to sync a page. */
const SYNC_TIMEOUT_MS = 20_000

/** A page a session or another tab has sends its text itself: looked at again this soon. */
const BUSY_MS = 2_000
/** After a failed attempt, the next one for that page starts this much later. */
const FAILED_MS = 60_000

/** When a page is due again, by its id; at once without an entry. */
const nextAt = new Map<string, number>()

/** Whether the text of a page is still sent by itself. */
const sendable = (record: StagedPage) => isUnsent(record) && !record.stuck

/** How long until the next of `records` is due, 0 for now; null when nothing is to be sent. */
export function unsentDueIn(records: readonly StagedPage[]): number | null {
  const due = records.filter(sendable).map((r) => nextAt.get(r.reservationId) ?? 0)
  return due.length === 0 ? null : Math.max(0, Math.min(...due) - Date.now())
}

/** What an attempt found: the text is there, or somebody else sends it, or it did not work now. */
type Outcome = 'sent' | 'busy' | 'failed'

export interface SendOptions {
  store?: OfflineStore
  openSession?: (id: string) => DocumentSession
  /** Also pages whose next attempt is planned for later. */
  now?: boolean
  /** Text of a page was set aside instead ("Kept copies"). */
  onKept?: (record: StagedPage) => void
}

/** Sends what the closed pages of the current account still have to send, one after the other. */
export async function sendUnsent(options: SendOptions = {}): Promise<void> {
  for (const record of (await ownPages()).filter(sendable)) {
    const id = record.reservationId
    if (!options.now && (nextAt.get(id) ?? 0) > Date.now()) continue
    let outcome: Outcome
    try {
      outcome = await send(record, options)
    } catch (error) {
      console.warn(`mkdocseditor: could not send the text of ${record.path}`, error)
      outcome = 'failed'
    }
    if (outcome === 'sent') nextAt.delete(id)
    else nextAt.set(id, Date.now() + (outcome === 'busy' ? BUSY_MS : FAILED_MS))
  }
}

async function send(
  record: StagedPage,
  {
    store = localCopies().store,
    openSession = (page) => createDocumentSession(page, { background: true }),
    onKept,
  }: SendOptions,
): Promise<Outcome> {
  const id = record.reservationId
  if (!record.applied && !(await applyStoredAnswer(record, store))) return 'busy'
  const before = await settled(id, store)
  if (before !== false) return before === null ? 'busy' : 'sent'
  const { status, opened } = await syncOnce(id, openSession(id))
  if (status.keptVersion) onKept?.(record)
  // the copy is for whoever opened the page now
  if (opened) return 'busy'
  const after = await settled(id, store)
  if (after !== false) return after === null ? 'busy' : 'sent'
  const stuck = whyStuck(status)
  if (stuck) {
    await pageQueue().patch(id, (r) => (isUnsent(r) ? { stuck, stuckClosed: undefined } : null))
    return 'sent'
  }
  return (await rejectDeleted(id)) ? 'sent' : 'failed'
}

/** Why the server will not take the text however often it is sent, or undefined. */
function whyStuck(status: SessionStatus): StagedPage['stuck'] {
  if (status.failure === 'too-large' || status.failure === 'refused') return status.failure
  return status.connection === 'online' && status.readOnly ? 'read-only' : undefined
}

/** "Try again" for a page that is `stuck`. */
export async function retryStuck(id: string): Promise<void> {
  nextAt.delete(id)
  await pageQueue().patch(id, { stuck: undefined, stuckClosed: undefined })
}

/**
 * Whether the server has all of the closed page `id`, whose record then says so. Null while a
 * session has the page, or another tab its text.
 */
async function settled(id: string, store: OfflineStore): Promise<boolean | null> {
  const release = await store.claim(id)
  if (!release) return null
  try {
    const record = await pageQueue().get(id)
    if (record && (await inOtherTab(record))) return null
    const copy = await store.get(id, true)
    if (copy && !(await copySynced(copy))) return false
    await pageQueue().patch(id, (r) => (r.unsent ? SENT : null))
    return true
  } finally {
    release()
  }
}

/**
 * Waits until the session synced its page, or cannot do it now, or the page is opened, then closes
 * it. Resolves once it gave up the stored copy, with its last status and whether the page was
 * opened.
 */
function syncOnce(
  id: string,
  session: DocumentSession,
): Promise<{ status: SessionStatus; opened: boolean }> {
  return new Promise((resolve) => {
    let ended: Promise<void> | null = null
    const end = (opened: boolean) => {
      ended ??= (async () => {
        const status = session.status.value
        clearTimeout(timer)
        stop()
        unregister()
        globalThis.removeEventListener?.('offline', onOffline)
        session.close()
        await session.released
        resolve({ status, opened })
      })()
      return ended
    }
    const onOffline = () => void end(false)
    const timer = setTimeout(onOffline, SYNC_TIMEOUT_MS)
    const unregister = backgroundStarted(id, () => end(true))
    const stop = watch(session.status, ({ connection, unsynced, readOnly }) => {
      // `offline` says nothing: a session with a stored copy is that until it is connected
      if (connection === 'closed' || (connection === 'online' && (!unsynced || readOnly)))
        void end(false)
    })
    globalThis.addEventListener?.('offline', onOffline)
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
    if (!(error instanceof ApiError) || !error.isGone) {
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
          ...SENT,
          dismissed: undefined,
          doneAt: undefined,
        }
      : null,
  )
  return true
}
