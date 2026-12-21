/** The texts of the pages of a folder print (`docs/pdf.md` of the backend, section 7). */
import { ApiError, useApi } from '@/api'
import type { DocumentModel } from '@/api'
import { usePagesStore } from '@/stores/pages'
import { loadAutomerge, sameHeads } from '@/sync/automerge'
import type { DocContent } from '@/sync/automerge'
import { localCopies } from '@/sync/localCopies'
import { wikiCopy } from '@/sync/wikiCopy'
import type { StoredPage } from '@/sync/wikiCopy'

/** The text of a stored copy, and whether it has edits the server does not have yet. */
async function localText(id: string): Promise<{ text: string; unsynced: boolean } | null> {
  const { store, unowned } = localCopies()
  const copy = (await store.get(id)) ?? (await unowned?.get(id))
  if (!copy) return null
  const A = await loadAutomerge()
  const doc = A.load<DocContent>(copy.bytes)
  return { text: doc.content, unsynced: !sameHeads(A.getHeads(doc), copy.serverHeads) }
}

/**
 * Why a page could not be got: the server is out of reach (`offline`), the page is not on the
 * server any more (`gone`), the server refused it (`refused`, the session ended), or another
 * error (`failed`).
 */
export type UnavailableReason = 'offline' | 'gone' | 'refused' | 'failed'

export interface FolderTexts {
  /** The text of every page this device could get, by document id. */
  texts: Map<string, string>
  /** The pages it could not get, and why. */
  unavailable: { document: DocumentModel; reason: UnavailableReason }[]
}

function reasonOf(error: ApiError): UnavailableReason {
  if (error.isNetworkError) return 'offline'
  if (error.status === 404) return 'gone'
  if (error.status === 401 || error.status === 403) return 'refused'
  return 'failed'
}

/**
 * The texts of `documents` as this device has them: a page with edits that are not synced yet
 * prints its local text, the others the server's. Pages that changed since they were last
 * fetched are fetched again. Offline, the newest text here is taken: the local copy of the page,
 * else the text fetched last.
 */
export async function folderTexts(
  documents: DocumentModel[],
  options: { signal?: AbortSignal; progress?: (done: number) => void } = {},
): Promise<FolderTexts> {
  const store = usePagesStore()
  const stored: Map<string, StoredPage> =
    store.pages.size > 0 ? store.pages : await wikiCopy().pages()
  const copies = new Set(await localCopies().store.keys())
  const unowned = localCopies().unowned
  if (unowned) for (const id of await unowned.keys()) copies.add(id)

  const texts = new Map<string, string>()
  const unavailable: FolderTexts['unavailable'] = []
  /** Set once the server is out of reach or refuses: the other pages come from here alone. */
  let stopped: UnavailableReason | null = null
  let done = 0
  for (const document of documents) {
    options.signal?.throwIfAborted()
    let local: { text: string; unsynced: boolean } | null = null
    if (copies.has(document.id)) {
      try {
        local = await localText(document.id)
      } catch (error) {
        console.warn(`print: the local copy of ${document.name} could not be read`, error)
      }
    }
    const page = stored.get(document.id)
    let text: string | null = local?.unsynced ? local.text : null
    if (text === null && page && page.modtime === document.modtime) text = page.text
    let reason: UnavailableReason | null = stopped
    if (text === null && !stopped) {
      try {
        text = await useApi().getDocumentContent(document.id, options.signal)
      } catch (error) {
        options.signal?.throwIfAborted()
        if (!(error instanceof ApiError)) throw error
        reason = reasonOf(error)
        if (reason === 'offline' || reason === 'refused') stopped = reason
        console.warn(`print: could not fetch ${document.name}`, error)
      }
    }
    // the copy of the open editor is newer than a text fetched before the last change
    text ??= local?.text ?? page?.text ?? null
    if (text === null) unavailable.push({ document, reason: reason ?? 'failed' })
    else texts.set(document.id, text)
    options.progress?.(++done)
  }
  return { texts, unavailable }
}
