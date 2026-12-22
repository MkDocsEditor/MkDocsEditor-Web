/**
 * Files and pages of this browser that the server created under another name than asked, because
 * the name was taken (`docs/offline-resources.md` section 8). The server corrects the links this
 * browser wrote to the name it asked for, by the actor of the session that wrote them. After an
 * epoch rebase that actor is new, and the server has to hear of it: the item is registered once
 * more, with the page and its new actor, also when it is long done (section 5).
 *
 * That needs little of an item, for as long as the server looks at its links. One entry per item in
 * `localStorage`, so that tabs do not overwrite each other's.
 */
import { useApi } from '@/api'
import type { ReservationDocument, ReservationItem, ReservationResult } from '@/api'
import { getConfig } from '@/config'
import { findReferences } from '@/markdown/references'
import { linkedPath } from '@/services/treeIndex'

import { accountKey } from './account'
import { unsentAuthors } from './automerge'
import type { AutomergeApi, DocContent } from './automerge'
import { localCopies } from './localCopies'
import { typedCopyId } from './offlineStore'
import type { StoredCopy } from './offlineStore'
import { refusedForGood } from './refusals'
import { sameOwner } from './uploadQueue'
import type { UploadOwner } from './uploadQueue'

const PREFIX = 'mkdocseditor-renamed:'
/** The server corrects links for 30 days after an item is done; a bit less, for its clock. */
const KEEP_MS = 29 * 24 * 60 * 60 * 1000
/** Items per call the server takes. */
const BATCH = 100
/** The pages an item may name (`documents`). */
export const MAX_DOCUMENTS = 100

/** What a repeated registration of a done item needs. */
export interface RenamedItem extends Pick<
  ReservationItem,
  'reservationId' | 'path' | 'sha256' | 'size' | 'mimeType'
> {
  type: 'resource' | 'document'
  owner: UploadOwner
  /** When this browser heard that it is done, by its own clock. */
  doneAt: number
  /** When it heard of the other name, for a file before it was sent. Not known in older entries. */
  namedAt?: number
  /** Pages with a new actor the server has not heard of yet. */
  due?: ReservationDocument[]
}

/** A page whose session has a new actor, with its text and the paths its links may start from. */
export interface RebasedPage {
  id: string
  actorId: string
  text: string
  /** The path it had when its unsynced text was typed, and the one it has now. */
  paths: readonly (string | undefined)[]
  /** When the user typed the newest unsynced edit; undefined when that is not known. */
  typedAt?: number
}

/**
 * The pages rebased in this tab, per account, and when: an item may be done, and renamed, only
 * after that.
 */
const rebased = new Map<string, { page: RebasedPage; owner: UploadOwner; at: number }>()

/** The links of a page by the path they lead to, read from each of `paths`, the first one first. */
export function linksOf(
  text: string,
  paths: readonly (string | undefined)[],
): Map<string, { path: string; destination: string }> {
  const links = new Map<string, { path: string; destination: string }>()
  for (const { target, path, destination } of targetsOf(text, paths))
    if (!links.has(target)) links.set(target, { path, destination })
  return links
}

function targetsOf(text: string, paths: readonly (string | undefined)[]) {
  const references = findReferences(text)
  return [...new Set(paths)].flatMap((path) => {
    if (!path) return []
    const folder = path.split('/').slice(0, -1).join('/')
    return references.flatMap(({ destination, from, to }) => {
      const target = linkedPath(folder, destination)
      return target === null ? [] : [{ target, path, destination, from, to }]
    })
  })
}

/**
 * The links of the stored copy `copy` of page `id` to the items at `wanted`, by path, in the form a
 * registration names them: once for each actor that typed one the server may not have.
 */
export function unsentLinks(
  A: AutomergeApi,
  id: string,
  copy: StoredCopy,
  paths: readonly (string | undefined)[],
  wanted: { has(path: string): boolean },
): Map<string, ReservationDocument[]> {
  const doc = A.load<DocContent>(copy.bytes)
  const authorsOf = unsentAuthors(A, doc, copy)
  const links = new Map<string, ReservationDocument[]>()
  for (const { target, path, destination, from, to } of targetsOf(doc.content, paths)) {
    if (!wanted.has(target)) continue
    const documents = links.get(target) ?? []
    links.set(target, documents)
    for (const actorId of authorsOf(from, to))
      if (!documents.some((d) => d.actorId === actorId))
        documents.push({ id, actorId, path, destination })
  }
  return links
}

function write(item: RenamedItem): void {
  try {
    localStorage.setItem(PREFIX + item.reservationId, JSON.stringify(item))
  } catch (error) {
    console.warn(`mkdocseditor: could not note the new name of ${item.path}`, error)
  }
}

function read(key: string): RenamedItem | null {
  try {
    const text = localStorage.getItem(key)
    return text === null ? null : (JSON.parse(text) as RenamedItem)
  } catch (error) {
    console.warn(`mkdocseditor: could not read ${key}`, error)
    return null
  }
}

function currentOwner(): UploadOwner {
  return { server: getConfig().backendUrl, account: accountKey() }
}

/** The items of an account; older ones are dropped, of every account. */
function ownItems(owner = currentOwner()): RenamedItem[] {
  const items: RenamedItem[] = []
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(PREFIX)) continue
      const item = read(key)
      if (!item || Date.now() - item.doneAt > KEEP_MS) localStorage.removeItem(key)
      else if (sameOwner(item.owner, owner)) items.push(item)
    }
  } catch (error) {
    console.warn('mkdocseditor: could not read the names the server changed', error)
  }
  return items
}

function withDue(item: RenamedItem, documents: readonly ReservationDocument[]): RenamedItem {
  const due = [...(item.due ?? [])]
  for (const next of documents)
    if (!due.some((d) => d.id === next.id && d.actorId === next.actorId)) due.push(next)
  // the newest: an older actor of a page has no unsynced text any more
  return { ...item, due: due.slice(-MAX_DOCUMENTS) }
}

/** The page as `documents` names it, when it links to the item's requested path. */
function linkFrom(page: RebasedPage, item: Pick<RenamedItem, 'path'>): ReservationDocument[] {
  const link = linksOf(page.text, page.paths).get(item.path)
  return link ? [{ id: page.id, actorId: page.actorId, ...link }] : []
}

/**
 * Whether the unsynced links of a page to the requested path of `item` are certainly from before it
 * got another name. Typed later, a link to that path means whatever has the name now, and the
 * server would change it to `item` all the same. It corrects all links of an actor together, so
 * one later edit is enough to leave them alone: a link with the old name is better than a correct
 * one made wrong. (If the clock was set back in between, this can be wrong.)
 */
export function typedBefore(page: RebasedPage, item: Pick<RenamedItem, 'namedAt'>): boolean {
  return isBefore(page.typedAt, item)
}

/** Whether `time` is certainly from before this browser heard of the other name of `item`. */
function isBefore(time: number | undefined, { namedAt }: Pick<RenamedItem, 'namedAt'>): boolean {
  return time !== undefined && namedAt !== undefined && time <= namedAt
}

/**
 * The server created `item` under another name than asked. `documents`: pages whose actor changed
 * while it was registered or sent, which the server has not heard of. They join the ones an
 * earlier call noted, maybe in another tab.
 */
export function rememberRenamed(
  item: Omit<RenamedItem, 'due'>,
  documents: readonly ReservationDocument[] = [],
): void {
  const entry = read(PREFIX + item.reservationId) ?? item
  const missed = [...documents]
  for (const { page, owner, at } of rebased.values())
    // what linked to it before it had another name means it
    if (sameOwner(owner, item.owner) && (isBefore(at, entry) || typedBefore(page, entry)))
      missed.push(...linkFrom(page, item))
  write(missed.length > 0 ? withDue(entry, missed) : entry)
}

/** A page of `owner` has a new actor: the renamed items it links to are due (`sendDue`). */
export function noteRebased(page: RebasedPage, owner: UploadOwner): void {
  const key = JSON.stringify([owner.server, owner.account, page.id])
  rebased.set(key, { page, owner, at: Date.now() })
  for (const item of ownItems(owner)) {
    if (!typedBefore(page, item)) continue
    const documents = linkFrom(page, item)
    if (documents.length > 0) write(withDue(item, documents))
  }
}

/** Whether page `id` was rebased after `time`: a copy from before does not have its new actor. */
export function rebasedSince(id: string, time: number): boolean {
  return Array.from(rebased.values()).some(({ page, at }) => page.id === id && at >= time)
}

/** The items the server has to hear of again. */
export function dueItems(): RenamedItem[] {
  return ownItems().filter((item) => item.due !== undefined)
}

/** The server heard of the due pages of `sent`, or refuses them; what came in meanwhile stays due. */
function settle(sent: RenamedItem): void {
  const now = read(PREFIX + sent.reservationId)
  if (!now) return
  const due = now.due?.filter(
    (d) => !sent.due?.some((s) => s.id === d.id && s.actorId === d.actorId),
  )
  write({ ...now, due: due && due.length > 0 ? due : undefined })
}

/**
 * Whether the user typed in a due page after `item` got its name: its links can mean something else
 * since then (`typedBefore`), however long ago it was noted. Not known counts as later. Rejects
 * when the copy cannot be read now.
 */
async function typedLater(page: ReservationDocument, item: RenamedItem): Promise<boolean> {
  const { store } = localCopies()
  for (const key of [page.id, typedCopyId(page.id, page.actorId)]) {
    const copy = await store.get(key, true)
    if (copy && !isBefore(copy.actorTypedAt ?? copy.typedAt, item)) return true
  }
  return false
}

/** The due pages of an item that can go now; those with later edits are not due any more. */
async function sendable(item: RenamedItem): Promise<RenamedItem> {
  const due: ReservationDocument[] = []
  const later: ReservationDocument[] = []
  for (const page of item.due ?? []) {
    try {
      ;((await typedLater(page, item)) ? later : due).push(page)
    } catch (error) {
      console.warn(`mkdocseditor: could not read when ${page.id} was edited, trying later`, error)
    }
  }
  if (later.length > 0) settle({ ...item, due: later })
  return { ...item, due }
}

/** Registers the due items again. Rejects when the server could not be asked. */
export async function sendDue(device: string, requestSignal: () => AbortSignal): Promise<void> {
  const items: RenamedItem[] = []
  for (const item of dueItems()) {
    const ready = await sendable(item)
    if (ready.due?.length) items.push(ready)
  }
  for (let i = 0; i < items.length; i += BATCH) {
    const batch = items.slice(i, i + BATCH)
    let results: ReservationResult[]
    try {
      results = await useApi().registerReservations(
        batch.map(({ reservationId, type, path, sha256, size, mimeType, due }) => ({
          reservationId,
          type,
          path,
          ...(type === 'resource' ? { sha256, size, mimeType, mode: 'create' as const } : {}),
          documents: due,
        })),
        device,
        requestSignal(),
      )
    } catch (error) {
      if (!refusedForGood(error)) throw error
      // else every later registration would fail with them
      console.warn('mkdocseditor: the server refused to correct links to renamed items', error)
      batch.forEach(settle)
      continue
    }
    for (const [index, item] of batch.entries()) {
      const result = results[index]
      if (result?.reservationId !== item.reservationId) continue
      if (result.state === 'done') settle(item)
      else await forget(item, result)
    }
  }
}

/** The server does not know the item any more: nothing to correct, and nothing to send. */
async function forget(item: RenamedItem, result: ReservationResult): Promise<void> {
  console.warn('mkdocseditor: the server lost the registration of a file or page', result)
  // it reserved the name anew. The entry only goes once that is undone: a failure tries again
  if (result.state === 'registered') {
    try {
      await useApi().cancelReservation(item.reservationId)
    } catch (error) {
      if (!refusedForGood(error)) throw error
      console.warn('mkdocseditor: the server keeps the registration of a renamed file', error)
    }
  }
  localStorage.removeItem(PREFIX + item.reservationId)
}

/** Forgets the pages rebased in this tab: for tests. */
export function forgetRebased(): void {
  rebased.clear()
}
