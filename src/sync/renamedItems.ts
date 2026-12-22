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
import type { ReservationDocument, ReservationItem } from '@/api'
import { getConfig } from '@/config'
import { findReferences } from '@/markdown/references'
import { linkedPath } from '@/services/treeIndex'

import { accountKey } from './account'
import { sameOwner } from './uploadQueue'
import type { UploadOwner } from './uploadQueue'

const PREFIX = 'mkdocseditor-renamed:'
/** The server corrects links for 30 days after an item is done; a bit less, for its clock. */
const KEEP_MS = 29 * 24 * 60 * 60 * 1000
/** Items per call the server takes. */
const BATCH = 100
/** The pages an item may name (`documents`). */
const MAX_DOCUMENTS = 100

/** What a repeated registration of a done item needs. */
export interface RenamedItem extends Pick<
  ReservationItem,
  'reservationId' | 'path' | 'sha256' | 'size' | 'mimeType'
> {
  type: 'resource' | 'document'
  owner: UploadOwner
  doneAt: number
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
}

/** The pages rebased in this tab: an item may be done, and renamed, only after that. */
const rebased = new Map<string, RebasedPage>()

/** The links of a page by the path they lead to, read from each of `paths`, the first one first. */
export function linksOf(
  text: string,
  paths: readonly (string | undefined)[],
): Map<string, { path: string; destination: string }> {
  const links = new Map<string, { path: string; destination: string }>()
  const references = findReferences(text)
  for (const path of new Set(paths)) {
    if (!path) continue
    const folder = path.split('/').slice(0, -1).join('/')
    for (const { destination } of references) {
      const target = linkedPath(folder, destination)
      if (target !== null && !links.has(target)) links.set(target, { path, destination })
    }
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

/** The items of the current account; older ones are dropped, of every account. */
function ownItems(): RenamedItem[] {
  const owner = { server: getConfig().backendUrl, account: accountKey() }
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
 * The server created `item` under another name than asked. `documents`: pages whose actor changed
 * while it was registered or sent, which the server has not heard of.
 */
export function rememberRenamed(
  item: Omit<RenamedItem, 'doneAt' | 'due'>,
  documents: readonly ReservationDocument[] = [],
): void {
  const missed = [...documents, ...[...rebased.values()].flatMap((page) => linkFrom(page, item))]
  const entry: RenamedItem = { ...item, doneAt: Date.now() }
  write(missed.length > 0 ? withDue(entry, missed) : entry)
}

/** A page has a new actor: the renamed items it links to are due (`sendDue`). */
export function noteRebased(page: RebasedPage): void {
  rebased.set(page.id, page)
  for (const item of ownItems()) {
    const documents = linkFrom(page, item)
    if (documents.length > 0) write(withDue(item, documents))
  }
}

/** The items the server has to hear of again. */
export function dueItems(): RenamedItem[] {
  return ownItems().filter((item) => item.due !== undefined)
}

/** The server does not take the due items: it does not hear of them again. */
export function dropDue(): void {
  for (const item of dueItems()) write({ ...item, due: undefined })
}

/** Registers the due items again. Rejects when the server could not be asked. */
export async function sendDue(device: string, requestSignal: () => AbortSignal): Promise<void> {
  const items = dueItems()
  for (let i = 0; i < items.length; i += BATCH) {
    const batch = items.slice(i, i + BATCH)
    const results = await useApi().registerReservations(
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
    for (const [index, item] of batch.entries()) {
      const result = results[index]
      if (result?.reservationId !== item.reservationId) continue
      if (result.state === 'done') {
        // what came in meanwhile stays due
        const now = read(PREFIX + item.reservationId)
        if (!now) continue
        const due = now.due?.filter(
          (d) => !item.due?.some((s) => s.id === d.id && s.actorId === d.actorId),
        )
        write({ ...now, due: due && due.length > 0 ? due : undefined })
        continue
      }
      // the server does not know it any more: nothing to correct, and nothing to send
      console.warn('mkdocseditor: the server lost the registration of a file or page', result)
      localStorage.removeItem(PREFIX + item.reservationId)
      if (result.state === 'registered') await useApi().cancelReservation(item.reservationId)
    }
  }
}

/** Forgets the pages rebased in this tab: for tests. */
export function forgetRebased(): void {
  rebased.clear()
}
