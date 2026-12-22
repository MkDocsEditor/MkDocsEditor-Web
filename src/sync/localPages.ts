/**
 * Pages and folders created in this browser (`docs/offline-resources.md` of the backend,
 * sections 7 and 20, and `docs/stable-ids.md` section 7): created here first, online too, then
 * registered at `POST /reservations/` before the files, which may link to them. The reservation id
 * is the id of the item from the start, here and on the server. A page is an Automerge document
 * made here, stored under that id with a placeholder epoch; the server adopts it as it is, and the
 * copy takes the epoch and heads of the answer, then connects.
 */
import { ApiError, useApi } from '@/api'
import type { ReservationDocument, ReservationItem, ReservationResult } from '@/api'
import { getConfig } from '@/config'
import { newPageText } from '@/markdown/frontMatter'
import { MessageError } from '@/services/messageError'

import { accountKey } from './account'
import { loadAutomerge, sameHeads } from './automerge'
import type { AmDoc, AutomergeApi, DocContent } from './automerge'
import { randomHexId } from './instance'
import { localCopies } from './localCopies'
import {
  accountStore,
  getOfflineStore,
  movedSafely,
  moveKeptCopies,
  unownedStore,
} from './offlineStore'
import type { OfflineStore, StoredCopy } from './offlineStore'
import { isPlaceholderEpoch, landedElsewhere, pageQueue, placeholderEpoch } from './pageQueue'
import type { PageChange, StagedPage } from './pageQueue'
import { toBase64 } from './protocol'
import { refusedForGood } from './refusals'
import { MAX_DOCUMENTS, noteRebased, rememberRenamed, unsentLinks } from './renamedItems'
import {
  TAB_ID,
  askForPersistence,
  holdTabLock,
  sameOwner,
  tabAlive,
  uploadQueue,
} from './uploadQueue'
import type { StagedUpload, UploadOwner } from './uploadQueue'
import { moveView } from './viewMemory'

/** The longest text of a page the server adopts, in UTF-8 bytes. */
export const MAX_PAGE_TEXT_BYTES = 512 * 1024
/** The largest saved state of a page the server adopts. */
export const MAX_PAGE_STATE_BYTES = 4 * 1024 * 1024
/** Items per `POST /reservations/`. */
const REGISTER_BATCH = 100
/** What a call may carry: the server takes at most 16 MiB, with room for the JSON around it. */
const REGISTER_BYTES = 15 * 1024 * 1024
/** How long a registration may take before it counts as failed. */
const REGISTER_TIMEOUT_MS = 30_000
/** How long the record of a created page or folder stays, for tabs that have not seen it yet. */
const KEEP_DONE_MS = 24 * 60 * 60 * 1000
/** How long the record of a folder that joined another one stays: routes name its own id. */
const KEEP_JOINED_MS = 30 * 24 * 60 * 60 * 1000
/** Rejections after which the same item goes again under a new reservation id at once. */
const RENEW_REASONS = ['foreign-reservation', 'id-exists', 'changed']
/** Rejections that pass by themselves: the item stays staged and goes again later. */
const LATER_REASONS = ['internal', 'quota']
/** How often a discard asks the server, or follows an item to its new id, before it gives up. */
const MAX_DISCARD_ROUNDS = 5
/** A page registered this soon after it was created has no links from other pages to look for. */
const JUST_CREATED_MS = 5_000
/**
 * Links to a page may be older than the page (the link first, then the page): pages edited up to
 * this long before it was created are searched for them too.
 */
const LINKS_BEFORE_MS = 24 * 60 * 60 * 1000

/** Who the items of now belong to: this server and the signed-in account. */
function currentOwner(): UploadOwner {
  return { server: getConfig().backendUrl, account: accountKey() }
}

/** What the server answered for a page, for its session. */
export interface PageAnswer {
  epoch: string
  heads: string[]
}

export function answerOf(record: StagedPage): PageAnswer | null {
  if (record.type !== 'document' || record.state !== 'done' || !record.epoch) return null
  return { epoch: record.epoch, heads: record.heads ?? [] }
}

/** Events of the pages and folders, for the stores. */
export interface PageListeners {
  /** The server created the item, at another path than asked when `renamed`. */
  done?(record: StagedPage): void
  /** A page registers again under a new id: its route, search entry and links follow. */
  renewed?(oldId: string, newId: string): void
}

const listeners = new Set<PageListeners>()

export function onPages(listener: PageListeners): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The records of the current account on this server, also those the server created. */
export async function ownPages(): Promise<StagedPage[]> {
  const owner = currentOwner()
  return (await pageQueue().all()).filter((r) => sameOwner(r.owner, owner))
}

/**
 * Whether the server adopted a page that may have text only here: typed since the registration, or
 * its answer is not in the stored copy yet (the page was just closing).
 */
export function isUnsent(record: StagedPage): boolean {
  if (answerOf(record) === null || record.discarded) return false
  return record.unsent === true || !record.applied
}

/**
 * The pages and folders another account of this server created here that the server does not have:
 * only that account may register them (`docs/offline-resources.md` section 16).
 */
export async function foreignPages(): Promise<StagedPage[]> {
  const owner = currentOwner()
  return (await pageQueue().all()).filter(
    (r) =>
      r.owner.server === owner.server &&
      r.owner.account !== owner.account &&
      r.state !== 'done' &&
      !r.discarded,
  )
}

/** Drops pages and folders of other accounts, with the text of the pages, from this browser. */
export async function discardForeignPages(
  records: readonly StagedPage[],
  raw: OfflineStore = getOfflineStore(),
): Promise<void> {
  for (const { reservationId, owner } of records) {
    // the account may have signed in in another tab and registered it meanwhile. Marked first: when
    // this is cut short, the page is not registered, and its account finishes the discard
    const record = await update(reservationId, (r) =>
      r.state === 'done' ? null : { discarded: true },
    )
    if (!record?.discarded) continue
    const account = decodeURIComponent(owner.account)
    await finishDiscard(record, account ? accountStore(raw, account) : unownedStore(raw))
  }
}

/** The pages and folders of the current account waiting for their registration. */
export async function stagedPages(): Promise<StagedPage[]> {
  return (await ownPages()).filter((r) => r.state === 'staged' && !r.discarded)
}

/**
 * The stored copy of a page that is still under an id it had before, as one of its id now: on a full
 * disk its move there was only in the memory of a tab that is gone. Rejects when a copy cannot be
 * read, and while the tab with the newer text is open.
 */
export async function formerCopy(
  record: StagedPage,
  store: OfflineStore = localCopies().store,
): Promise<StoredCopy | undefined> {
  if (record.state === 'done') return undefined
  for (const id of [...(record.formerIds ?? [])].reverse()) {
    const copy = await store.get(id, true)
    if (!copy) continue
    if (await inOtherTab(record)) throw new Error('the text of the page is in another tab')
    return {
      ...copy,
      documentId: record.reservationId,
      epoch: placeholderEpoch(record.reservationId),
      serverHeads: [],
      serverHeadsUnusable: undefined,
    }
  }
  return undefined
}

/** The text of a page of this browser from its stored copy; null without one. */
export async function localPageText(
  id: string,
  store: OfflineStore = localCopies().store,
): Promise<string | null> {
  let copy = await store.get(id, true)
  if (!copy) {
    const record = await pageQueue().get(id)
    copy = record && (await formerCopy(record, store))
  }
  if (!copy) return null
  const A = await loadAutomerge()
  return A.load<DocContent>(copy.bytes).content
}

/** What only the stores know. */
export interface PageContext {
  /** The path of a page in the tree. */
  pathOf(id: string): string | undefined
  /** Whether the connection to the server broke: a registration would not reach it either. */
  connectionLost(): boolean
}

let context: PageContext = { pathOf: () => undefined, connectionLost: () => false }

export function setPageContext(next: PageContext): void {
  context = next
}

/** The path of a page now, also of one the server does not have yet. */
export function pagePath(id: string): string | undefined {
  return context.pathOf(id)
}

function update(reservationId: string, change: PageChange): Promise<StagedPage | undefined> {
  return pageQueue().patch(reservationId, change)
}

function newRecord(type: StagedPage['type'], path: string): StagedPage {
  const now = Date.now()
  return {
    reservationId: crypto.randomUUID(),
    type,
    path,
    owner: currentOwner(),
    state: 'staged',
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * Creates a page here: an Automerge document of its own, whose root key `content` holds the page
 * template (the one case where a client creates `content`: the server adopts the whole history),
 * stored under its id with the placeholder epoch, which is never sent. When the browser does not
 * store it, the text is only in the memory of this tab (`memoryTab`); without `allowMemory` the
 * page is refused then, as it could be lost before it is ever sent.
 */
export async function createLocalPage(
  path: string,
  store: OfflineStore = localCopies().store,
  allowMemory = true,
): Promise<StagedPage> {
  askForPersistence()
  const record = newRecord('document', path)
  const A = await loadAutomerge()
  const actorId = randomHexId()
  const doc = A.change(A.init<DocContent>({ actor: actorId }), (d) => {
    d.content = newPageText(path)
  })
  const stored = await store.put({
    documentId: record.reservationId,
    epoch: placeholderEpoch(record.reservationId),
    actorId,
    bytes: A.save(doc),
    serverHeads: [],
    savedAt: Date.now(),
  })
  if (!stored) {
    if (!allowMemory) {
      await store.delete(record.reservationId)
      throw new MessageError(
        'No room in this browser for a new page: it cannot be created offline.',
      )
    }
    record.memoryTab = TAB_ID
    holdTabLock()
  }
  await pageQueue().put(record)
  return record
}

/** Creates a folder here; the server creates it at the registration. */
export async function createLocalFolder(path: string): Promise<StagedPage> {
  const record = newRecord('section', path)
  await pageQueue().put(record)
  return record
}

/** Why a page cannot be registered as it is here, or null. */
export function localProblem(text: string, state: Uint8Array): string | null {
  if (new TextEncoder().encode(text).length > MAX_PAGE_TEXT_BYTES)
    return 'The page is longer than the 512 KiB the server takes. Shorten it, then try again.'
  if (state.length > MAX_PAGE_STATE_BYTES)
    return 'The history of the page is larger than the 4 MiB the server takes.'
  return null
}

interface Prepared {
  record: StagedPage
  item: ReservationItem
  /** About what the item adds to the body. */
  bytes: number
}

/**
 * The pages of this browser that link to the new `pages`, with the actors of their edits, by
 * reservation id: when a name is taken, the server rewrites exactly their links
 * (`docs/offline-resources.md` section 8).
 */
async function linkingPages(
  pages: readonly StagedPage[],
  store: OfflineStore,
): Promise<Map<string, ReservationDocument[]>> {
  const found = new Map<string, ReservationDocument[]>()
  const wanted = pages.filter(
    (r) => r.type === 'document' && Date.now() - r.createdAt >= JUST_CREATED_MS,
  )
  if (wanted.length === 0) return found
  const byPath = new Map(wanted.map((r) => [r.path, r]))
  const since = Math.min(...wanted.map((r) => r.createdAt)) - LINKS_BEFORE_MS
  const own = new Map((await ownPages()).map((r) => [r.reservationId, r.finalPath ?? r.path]))
  const A = await loadAutomerge()
  for (const id of await store.keys()) {
    try {
      const copy = await store.get(id)
      if (!copy || copy.savedAt < since) continue
      // the page may have moved since its links were written
      const paths = [copy.path, context.pathOf(id) ?? own.get(id)]
      for (const [to, links] of unsentLinks(A, id, copy, paths, byPath)) {
        const target = byPath.get(to)!
        if (target.reservationId === id) continue
        const documents = found.get(target.reservationId) ?? []
        found.set(target.reservationId, documents)
        documents.push(...links.slice(0, MAX_DOCUMENTS - documents.length))
      }
    } catch (error) {
      console.warn(`mkdocseditor: could not look for links in the copy of ${id}`, error)
    }
  }
  return found
}

/**
 * Notes whether the browser stored the latest text of a page of this browser, or only this tab has
 * it in memory.
 */
export async function noteStored(id: string, durable: boolean): Promise<void> {
  if (!durable) holdTabLock()
  await update(id, (r) => {
    const memoryTab = durable ? undefined : TAB_ID
    return r.memoryTab === memoryTab ? null : { memoryTab }
  })
}

/** Whether the latest text of a page is only in the memory of another tab that is still open. */
export async function inOtherTab(record: StagedPage): Promise<boolean> {
  const tab = record.memoryTab
  return tab !== undefined && tab !== TAB_ID && (await tabAlive(tab))
}

/** The item of a record, or null when it cannot go (then the record says why). */
async function prepare(
  record: StagedPage,
  documents: ReservationDocument[] | undefined,
  store: OfflineStore,
): Promise<Prepared | null> {
  const base = { reservationId: record.reservationId, type: record.type, path: record.path }
  if (record.type === 'section') return { record, item: base, bytes: 1024 }
  // the text is in the memory of another tab, which registers it
  if (await inOtherTab(record)) return null
  let copy: StoredCopy | undefined
  try {
    copy = (await store.get(record.reservationId, true)) ?? (await formerCopy(record, store))
  } catch (error) {
    // it may be readable the next time: the page stays staged
    console.warn(`mkdocseditor: could not read the new page ${record.reservationId}`, error)
    return null
  }
  if (!copy) {
    await update(record.reservationId, (r) =>
      r.state === 'staged'
        ? {
            state: 'rejected',
            reason: 'lost',
            message: 'The page is not in this browser any more.',
          }
        : null,
    )
    return null
  }
  const A = await loadAutomerge()
  let text: string
  try {
    text = A.load<DocContent>(copy.bytes).content
  } catch (error) {
    // the other items go all the same
    console.error(`mkdocseditor: the new page ${record.reservationId} is damaged`, error)
    await update(record.reservationId, (r) =>
      r.state === 'staged' ? { state: 'rejected', reason: 'unreadable' } : null,
    )
    return null
  }
  const problem = localProblem(text, copy.bytes)
  if (problem) {
    await update(record.reservationId, (r) =>
      r.state === 'staged' ? { state: 'rejected', reason: 'too-long', message: problem } : null,
    )
    return null
  }
  const documentState = toBase64(copy.bytes)
  return {
    record,
    item: { ...base, documentState, ...(documents ? { documents } : {}) },
    bytes: documentState.length + JSON.stringify(documents ?? []).length + 1024,
  }
}

/** Calls of at most 100 items and about 15 MiB, in order. */
function batches(prepared: readonly Prepared[]): Prepared[][] {
  const result: Prepared[][] = []
  let current: Prepared[] = []
  let bytes = 0
  for (const entry of prepared) {
    if (
      current.length > 0 &&
      (current.length >= REGISTER_BATCH || bytes + entry.bytes > REGISTER_BYTES)
    ) {
      result.push(current)
      current = []
      bytes = 0
    }
    current.push(entry)
    bytes += entry.bytes
  }
  if (current.length > 0) result.push(current)
  return result
}

/**
 * Registers the staged pages and folders of the current account, folders first, and stores the
 * answers. Pages that wait for a new id are moved there first, where this tab can. Items of a
 * call the server refuses for good are rejected with a notice; rejects when it could not be asked.
 */
export async function registerPages(
  device: string,
  store: OfflineStore = localCopies().store,
  requestSignal: () => AbortSignal = () => AbortSignal.timeout(REGISTER_TIMEOUT_MS),
): Promise<void> {
  for (const record of await stagedPages())
    if (record.renewTo) await tryFinishRenew(record.reservationId, store)
  const staged = (await stagedPages())
    .filter((r) => !r.renewTo)
    .sort(
      (a, b) =>
        (a.type === 'section' ? 0 : 1) - (b.type === 'section' ? 0 : 1) ||
        a.path.split('/').length - b.path.split('/').length ||
        a.createdAt - b.createdAt,
    )
  if (staged.length === 0) return
  // Not even tried without a connection: an item counts as sent once a request may have reached
  // the server, and can then only be discarded after asking it.
  if (context.connectionLost() || (typeof navigator !== 'undefined' && !navigator.onLine))
    throw new ApiError('Server unreachable', 0)
  const linking = await linkingPages(staged, store)
  const prepared: Prepared[] = []
  for (const record of staged) {
    const entry = await prepare(record, linking.get(record.reservationId), store)
    if (entry) prepared.push(entry)
  }
  for (const planned of batches(prepared)) {
    const batch: Prepared[] = []
    for (const entry of planned) {
      // discarded meanwhile, or it gets a new id: it does not go
      const goes = (r: StagedPage) => r.state === 'staged' && !r.discarded && !r.renewTo
      // from now on the server may have them, also when the answer gets lost
      const marked = await update(entry.record.reservationId, (r) =>
        goes(r) ? { sent: true } : null,
      )
      if (marked && goes(marked)) batch.push(entry)
    }
    if (batch.length === 0) continue
    let results: ReservationResult[]
    try {
      results = await useApi().registerReservations(
        batch.map((entry) => entry.item),
        device,
        requestSignal(),
      )
    } catch (error) {
      if (!refusedForGood(error)) throw error
      console.warn('mkdocseditor: the server refused to register new pages', error)
      const reason = error.status === 403 ? 'not-allowed' : 'refused'
      for (const { record } of batch)
        await update(record.reservationId, (r) =>
          isAsSent(r, record) ? { state: 'rejected', reason, message: error.message } : null,
        )
      continue
    }
    for (const [index, { record }] of batch.entries()) {
      const result = results[index]
      if (result?.reservationId !== record.reservationId) continue
      try {
        await apply(record, result, store)
      } catch (error) {
        // the others get their answers all the same; this one is asked for or applied again
        console.warn(`mkdocseditor: could not store the answer for ${record.path}`, error)
      }
    }
  }
}

/**
 * Whether a refusal of `sent` still concerns the item: after a rename (of the folder around it, for
 * example) it goes again under the new path, and the late answer is about the old one.
 */
export function isAsSent(
  now: Pick<StagedPage | StagedUpload, 'state' | 'path'>,
  sent: Pick<StagedPage | StagedUpload, 'path'>,
): boolean {
  return now.state === 'staged' && now.path === sent.path
}

/**
 * A page is on the server under another id than before, for example one created again after it was
 * deleted there. Renamed items it links to were registered with its old id, which the server does
 * not find: they are due again with the new one.
 */
async function noteLinksAgain(page: StagedPage, copy: StoredCopy): Promise<void> {
  try {
    const A = await loadAutomerge()
    noteRebased(
      {
        id: page.reservationId,
        actorId: copy.actorId,
        text: A.load<DocContent>(copy.bytes).content,
        paths: [copy.path, page.path, page.finalPath],
        typedAt: copy.typedAt,
      },
      page.owner,
    )
  } catch (error) {
    console.warn(`mkdocseditor: could not look for links in ${page.path}`, error)
  }
}

async function apply(
  record: StagedPage,
  result: ReservationResult,
  store: OfflineStore,
): Promise<void> {
  if (result.state === 'done' && result.path && result.id) {
    if (record.type === 'document' && result.id !== record.reservationId)
      console.error('mkdocseditor: the server gave a new page another id', record, result)
    // before its session has the answer: once all is synced, the copy does not say when it was typed
    const before = record.formerIds?.length ? await store.get(record.reservationId) : undefined
    // the answer is stored first: whoever holds the copy next applies it
    const done = await update(record.reservationId, (r) =>
      r.state === 'staged' && !r.renewTo
        ? {
            state: 'done',
            finalPath: result.path,
            finalId: result.id,
            epoch: result.epoch,
            heads: result.heads ?? [],
            renamed: result.renamed,
            reason: undefined,
            message: undefined,
            doneAt: Date.now(),
          }
        : null,
    )
    if (done?.state !== 'done') return
    if (done.type === 'document' && done.finalPath && done.finalPath !== done.path)
      rememberRenamed({
        reservationId: done.reservationId,
        type: done.type,
        path: done.path,
        owner: done.owner,
        // the same answer had its name
        namedAt: done.doneAt,
        doneAt: done.doneAt ?? Date.now(),
      })
    if (done.type === 'document') {
      await applyStoredAnswer(done, store)
      if (before) await noteLinksAgain(done, before)
    }
    for (const listener of listeners) listener.done?.(done)
    return
  }
  const reason = result.reason ?? 'rejected'
  if (RENEW_REASONS.includes(reason)) {
    await renew(record.reservationId, store)
    return
  }
  if (reason === 'invalid')
    console.error('mkdocseditor: the server refused a malformed page or folder', result)
  const message = reason === 'invalid' && result.field ? result.field : result.message
  if (LATER_REASONS.includes(reason)) {
    // the server says that it does not have it
    await update(record.reservationId, (r) =>
      isAsSent(r, record) ? { reason, message, sent: undefined } : null,
    )
    return
  }
  await update(record.reservationId, (r) =>
    isAsSent(r, record) ? { state: 'rejected', reason, message } : null,
  )
}

/**
 * The server's answer goes into the stored copy of a page that no tab has open: its epoch and
 * the adopted heads. Text typed since the registration makes the page `unsent`: it goes in the
 * background (`unsentPages.ts`). Returns false when a tab has the page open (its session applies
 * the answer).
 */
export async function applyStoredAnswer(
  record: StagedPage,
  store: OfflineStore = localCopies().store,
): Promise<boolean> {
  const answer = answerOf(record)
  if (!answer || record.applied) return false
  // the tab that has the text applies the answer to it
  if (await inOtherTab(record)) return false
  const release = await store.claim(record.reservationId)
  if (!release) return false
  try {
    let copy = await store.get(record.reservationId, true)
    if (copy && isPlaceholderEpoch(copy.epoch)) {
      const A = await loadAutomerge()
      const usable = headsUsable(A, A.load<DocContent>(copy.bytes), answer.heads)
      copy = {
        ...copy,
        epoch: answer.epoch,
        serverHeads: usable ? answer.heads : [],
        serverHeadsUnusable: !usable || undefined,
        savedAt: Date.now(),
      }
      await noteStored(record.reservationId, await store.put(copy))
    }
    const unsent = copy !== undefined && !(await copySynced(copy))
    await update(record.reservationId, { applied: true, unsent: unsent || undefined })
  } finally {
    release()
  }
  return true
}

/** Whether the server has all of a stored copy, as far as the copy knows. */
export async function copySynced(copy: StoredCopy): Promise<boolean> {
  if (isPlaceholderEpoch(copy.epoch) || copy.serverHeadsUnusable) return false
  const A = await loadAutomerge()
  return sameHeads(A.getHeads(A.load<DocContent>(copy.bytes)), copy.serverHeads)
}

/**
 * Whether a document has the heads the server adopted. It should; if not, the next connection
 * takes the server's text as the base of its rebase, so the local text survives as it is.
 */
export function headsUsable(A: AutomergeApi, doc: AmDoc, heads: readonly string[]): boolean {
  try {
    if (heads.length > 0 && A.hasHeads(doc, [...heads])) return true
  } catch (error) {
    console.error('mkdocseditor: could not check the heads of a new page', error)
    return false
  }
  console.error('mkdocseditor: the new page lacks the heads the server adopted', heads)
  return false
}

/**
 * The item goes again under a new reservation id, which becomes its id (the old one is another
 * account's, or the server knows it for another item, or the page was deleted there). A folder
 * takes the new id at once. A page keeps its text: its stored copy moves to the new id first,
 * by this tab when no tab has it open, else by the session of the tab that has (`finishRenew`).
 */
export async function renew(
  reservationId: string,
  store: OfflineStore = localCopies().store,
): Promise<string | undefined> {
  const newId = crypto.randomUUID()
  const marked = await update(reservationId, (r) =>
    r.state === 'done' || r.renewTo ? null : { renewTo: newId },
  )
  if (!marked || marked.state === 'done') return undefined
  const next = marked.renewTo!
  await finishRenew(reservationId, store)
  return next
}

/**
 * Moves the stored copy of a page that waits for a new id there, when this tab can claim it, then
 * gives the record the new id. False when a tab has the page open: its session does it.
 */
export async function finishRenew(
  reservationId: string,
  store: OfflineStore = localCopies().store,
): Promise<boolean> {
  const record = await pageQueue().get(reservationId)
  if (!record?.renewTo) return false
  const newId = record.renewTo
  let durable: boolean | null = null
  if (record.type === 'document') {
    // the tab that has the text moves it
    if (await inOtherTab(record)) return false
    const release = await store.claim(reservationId)
    if (!release) return false
    try {
      // its copies set aside move along, or "Kept copies" would not find them any more. First, and
      // also without a copy: a move cut short after the copy went goes on here
      await moveKeptCopies(store, reservationId, newId)
      const copy = await store.get(reservationId, true)
      if (copy) {
        // written under the new id before the old record goes: a crash leaves two, never none
        durable = await store.put({
          ...copy,
          documentId: newId,
          epoch: placeholderEpoch(newId),
          serverHeads: [],
          serverHeadsUnusable: undefined,
          savedAt: Date.now(),
        })
        if (movedSafely(store, durable)) await store.delete(reservationId)
      }
    } finally {
      release()
    }
  }
  await completeRenew(reservationId)
  if (durable !== null) await noteStored(newId, durable)
  return true
}

/** `finishRenew` that logs a failure: the record keeps `renewTo`, so the next run tries again. */
async function tryFinishRenew(reservationId: string, store: OfflineStore): Promise<void> {
  try {
    await finishRenew(reservationId, store)
  } catch (error) {
    console.warn(`mkdocseditor: could not move the new page ${reservationId} to its new id`, error)
  }
}

/**
 * The stored copy of a page is under its new id (or it is a folder): the record takes the new id,
 * and what names the page by the old one follows. For the session that moved its copy itself.
 */
export async function completeRenew(reservationId: string): Promise<void> {
  const record = await pageQueue().get(reservationId)
  if (!record?.renewTo) return
  const newId = record.renewTo
  // before the record: a crash in between leaves `renewTo`, and the next start does it again
  if (record.type === 'document') {
    moveView(reservationId, newId)
    await renameLinks(reservationId, newId)
  }
  const replaced = await pageQueue().replace(reservationId, (r) =>
    r.renewTo === newId
      ? {
          ...r,
          reservationId: newId,
          formerIds: [...(r.formerIds ?? []), reservationId],
          renewTo: undefined,
          state: 'staged',
          reason: undefined,
          message: undefined,
          sent: undefined,
          dismissed: undefined,
          updatedAt: Date.now(),
        }
      : null,
  )
  if (!replaced) return
  for (const listener of listeners) listener.renewed?.(reservationId, newId)
}

/** Files that name the page `oldId` name it `newId` and register again. */
async function renameLinks(oldId: string, newId: string): Promise<void> {
  const queue = uploadQueue()
  const renamed = (d: ReservationDocument) => (d.id === oldId ? { ...d, id: newId } : d)
  for (const file of await queue.all()) {
    if (![...file.documents, ...(file.linked ?? [])].some((d) => d.id === oldId)) continue
    await queue.patch(file.reservationId, (r) =>
      r.state === 'cancelled' || r.state === 'done'
        ? null
        : {
            ...(r.state === 'rejected' &&
            r.reason === 'page-deleted' &&
            r.documents.some((d) => d.id === oldId)
              ? { state: 'staged' as const, reason: undefined, message: undefined }
              : {}),
            documents: r.documents.map(renamed),
            ...(r.linked ? { linked: r.linked.map(renamed) } : {}),
          },
    )
  }
}

/** Try again (or create again, after `page-deleted`) for a rejected page or folder. */
export async function retryPage(
  reservationId: string,
  store: OfflineStore = localCopies().store,
): Promise<void> {
  const record = await pageQueue().get(reservationId)
  if (!record || record.state !== 'rejected') return
  if (record.reason === 'page-deleted' || RENEW_REASONS.includes(record.reason ?? '')) {
    await update(reservationId, { state: 'staged', reason: undefined, message: undefined })
    try {
      await renew(reservationId, store)
    } catch (error) {
      console.warn(`mkdocseditor: could not give ${record.path} a new id yet`, error)
    }
    return
  }
  await update(reservationId, (r) =>
    r.state === 'rejected'
      ? { state: 'staged', reason: undefined, message: undefined, dismissed: undefined }
      : null,
  )
}

/** A page answered `page-deleted` is back on the server under its id: it goes again as it is. */
export async function reviveRestored(reservationId: string): Promise<void> {
  await update(reservationId, (r) =>
    r.state === 'rejected' && r.reason === 'page-deleted' && !r.discarded
      ? { state: 'staged', reason: undefined, message: undefined, dismissed: undefined }
      : null,
  )
}

/** Refusals that another name can help with (`docs/offline-resources.md` section 13). */
export const NAME_REASONS = ['invalid-name', 'blocked']

/**
 * Another name for a page or folder the server refused for its name, which goes again under it.
 * What this browser has in a renamed folder follows, or it would bring the old folder back; items
 * refused for the name of that folder go again too.
 */
export async function renamePage(reservationId: string, name: string): Promise<void> {
  const record = await pageQueue().get(reservationId)
  if (!record || record.state !== 'rejected' || !NAME_REASONS.includes(record.reason ?? '')) return
  const from = record.path
  const folder = from.split('/').slice(0, -1).join('/')
  const to = `${folder ? `${folder}/` : ''}${name}${record.type === 'document' ? '.md' : ''}`
  const inside = (path: string) => record.type === 'section' && path.startsWith(`${from}/`)
  const moved = (path: string) => (inside(path) ? to + path.slice(from.length) : path)
  const again = <T extends { state: string; reason?: string }>(r: T) =>
    r.state === 'rejected' && NAME_REASONS.includes(r.reason ?? '')
      ? { state: 'staged' as const, reason: undefined, message: undefined, dismissed: undefined }
      : {}
  // the content first: the folder still shows as refused when this is cut short
  for (const item of await ownPages())
    if (item.state !== 'done' && inside(item.path))
      await update(item.reservationId, (r) =>
        r.state === 'done' ? null : { path: moved(r.path), ...again(r) },
      )
  const owner = currentOwner()
  for (const file of await uploadQueue().all()) {
    if (!sameOwner(file.owner, owner)) continue
    if (!inside(file.path) && !file.documents.some((d) => d.path && inside(d.path))) continue
    await uploadQueue().patch(file.reservationId, (r) =>
      r.state === 'staged' || r.state === 'rejected'
        ? {
            path: moved(r.path),
            documents: r.documents.map((d) => ({
              ...d,
              ...(d.path ? { path: moved(d.path) } : {}),
            })),
            ...again(r),
          }
        : null,
    )
  }
  await update(reservationId, (r) => ({ path: to, ...again(r) }))
}

/**
 * Whether a file has to wait for a page: it links from a page of this browser that the server
 * does not have yet, which the server could not find.
 */
export function waitsForPage(
  file: { documents: readonly { id?: string }[] },
  pages: readonly StagedPage[],
): boolean {
  const waiting = new Set(
    pages
      .filter((p) => p.type === 'document' && p.state !== 'done')
      .flatMap((p) => [p.reservationId, ...(p.renewTo ? [p.renewTo] : [])]),
  )
  return file.documents.some((d) => d.id !== undefined && waiting.has(d.id))
}

/** What discarding found: gone, or the server had it already (then nothing was deleted). */
export type DiscardOutcome = { kind: 'discarded' } | { kind: 'exists'; record: StagedPage }

/**
 * Discards a page or folder the server does not have. One whose registration was sent may be
 * there already (a lost answer): it is registered again first, which rejects when the server
 * cannot be reached, and when the server has it, nothing is deleted.
 */
export async function discardPage(
  reservationId: string,
  register: () => Promise<void>,
  store: OfflineStore = localCopies().store,
): Promise<DiscardOutcome> {
  /** Only the server knows whether it has the item: a registration was sent, without an answer. */
  const uncertain = (r: StagedPage) => r.state === 'staged' && r.sent === true && !r.renewTo
  for (let i = 0; i < MAX_DISCARD_ROUNDS; i++) {
    const record = await currentRecord(reservationId)
    if (!record) return { kind: 'discarded' }
    if (record.state === 'done') return { kind: 'exists', record }
    if (uncertain(record)) {
      // it may get a new id on the way (`id-exists`): the next round follows it
      await register()
      continue
    }
    // the session of the page stops writing its copy first; not when another tab registered it, or
    // started to, just now
    const marked = await update(record.reservationId, (r) =>
      r.state === 'done' || uncertain(r) ? null : { discarded: true },
    )
    if (!marked?.discarded) continue
    await finishDiscard(marked, store)
    return { kind: 'discarded' }
  }
  throw new MessageError('The server did not say whether it has the item.')
}

/** The record of an item by its id, or by one it had before it registered again. */
async function currentRecord(id: string): Promise<StagedPage | undefined> {
  return (
    (await pageQueue().get(id)) ?? (await pageQueue().all()).find((r) => r.formerIds?.includes(id))
  )
}

async function finishDiscard(record: StagedPage, store: OfflineStore): Promise<void> {
  if (record.type === 'document') {
    await store.delete(record.reservationId)
    // its copy may be on the way to a new id
    if (record.renewTo) await store.delete(record.renewTo)
    // left when the disk was full while the page got its new id
    for (const id of record.formerIds ?? []) await store.delete(id)
  }
  await pageQueue().remove(record.reservationId)
}

/**
 * At the start: applies stored answers that no tab applied (the tab closed in between), moves the
 * copies of pages that wait for a new id, and drops the records of created pages and folders.
 */
export async function cleanUpPages(store: OfflineStore = localCopies().store): Promise<void> {
  const owner = currentOwner()
  for (const record of await pageQueue().all()) {
    const own = sameOwner(record.owner, owner)
    if (record.discarded) {
      // the tab closed while it discarded the page
      if (own) await finishDiscard(record, store)
      continue
    }
    if (record.renewTo) {
      if (own) await tryFinishRenew(record.reservationId, store)
      continue
    }
    if (record.state !== 'done') continue
    if (!record.applied && record.type === 'document') {
      try {
        if (own) await applyStoredAnswer(record, store)
      } catch (error) {
        console.warn(`mkdocseditor: could not apply the answer for ${record.path}`, error)
      }
      continue
    }
    // text typed since the registration still has to go
    if (record.unsent) continue
    // left when the disk was full while the page got its new id
    if (own && record.type === 'document')
      for (const id of record.formerIds ?? [])
        await store.delete(id).catch((error: unknown) => {
          console.warn(`mkdocseditor: could not clean up the local copy ${id}`, error)
        })
    // its notice is still open
    if (landedElsewhere(record) && !record.dismissed) continue
    const joined = record.finalId !== undefined && record.finalId !== record.reservationId
    const keep = joined ? KEEP_JOINED_MS : KEEP_DONE_MS
    if (Date.now() - (record.doneAt ?? record.updatedAt) > keep)
      await pageQueue().remove(record.reservationId)
  }
}
