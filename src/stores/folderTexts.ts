/** The texts of the pages of a folder print (`docs/pdf.md` of the backend, section 7). */
import { ApiError, useApi } from '@/api'
import type { DocumentModel } from '@/api'
import { usePagesStore } from '@/stores/pages'
import { loadAutomerge, sameHeads } from '@/sync/automerge'
import type { DocContent } from '@/sync/automerge'
import { localCopies } from '@/sync/localCopies'
import { wikiCopy } from '@/sync/wikiCopy'
import type { StoredPage } from '@/sync/wikiCopy'

/** The text of a stored copy with edits the server does not have yet, else null. */
async function unsyncedText(id: string): Promise<string | null> {
  const { store, unowned } = localCopies()
  const copy = (await store.get(id)) ?? (await unowned?.get(id))
  if (!copy) return null
  const A = await loadAutomerge()
  const doc = A.load<DocContent>(copy.bytes)
  return sameHeads(A.getHeads(doc), copy.serverHeads) ? null : doc.content
}

export interface FolderTexts {
  /** The text of every page this device could get, by document id. */
  texts: Map<string, string>
  /** The pages it could not get: offline, and never fetched on this device. */
  unavailable: DocumentModel[]
}

/**
 * The texts of `documents` as this device has them: a page with edits that are not synced yet
 * prints its local text, the others the server's. Pages that changed since they were last
 * fetched are fetched again; offline, the older text is taken.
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
  const unavailable: DocumentModel[] = []
  let offline = false
  let done = 0
  for (const document of documents) {
    options.signal?.throwIfAborted()
    let text: string | null = null
    if (copies.has(document.id)) {
      try {
        text = await unsyncedText(document.id)
      } catch (error) {
        console.warn(`print: the local copy of ${document.name} could not be read`, error)
      }
    }
    const page = stored.get(document.id)
    if (text === null && page && page.modtime === document.modtime) text = page.text
    if (text === null && !offline) {
      try {
        text = await useApi().getDocumentContent(document.id)
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
        // the server is out of reach: the other pages come from this device alone
        if (error.isNetworkError) offline = true
        console.warn(`print: could not fetch ${document.name}`, error)
      }
    }
    text ??= page?.text ?? null
    if (text === null) unavailable.push(document)
    else texts.set(document.id, text)
    options.progress?.(++done)
  }
  return { texts, unavailable }
}
