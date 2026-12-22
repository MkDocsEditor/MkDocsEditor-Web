import { currentAccount } from './account'
import { loadAutomerge, sameHeads } from './automerge'
import type { DocContent } from './automerge'
import {
  accountStore,
  getOfflineStore,
  keptCopies,
  typedCopyOf,
  unownedStore,
} from './offlineStore'
import type { KeptCopy, OfflineStore } from './offlineStore'
import { announceTexts } from './leftText'

export interface LocalCopies {
  /** Where the copies of the current user live. */
  store: OfflineStore
  /** Records of older versions, whose owner only the server can tell. */
  unowned?: OfflineStore
  /** Whose they are; null on a server without login. */
  account: string | null
}

const accounts = new Map<string, LocalCopies>()

/**
 * The stored copies for whoever is signed in now. Without a user (a server without login) there
 * are no accounts to keep apart, and copies have no owner.
 */
export function localCopies(): LocalCopies {
  const account = currentAccount()
  const raw = getOfflineStore()
  if (account === null) return { store: unownedStore(raw), account }
  let copies = accounts.get(account)
  if (!copies) {
    copies = { store: accountStore(raw, account), unowned: unownedStore(raw), account }
    accounts.set(account, copies)
  }
  return copies
}

/** All stores with copies of the current user, also those whose owner is not known yet. */
export function storesOfUser(): OfflineStore[] {
  const { store, unowned } = localCopies()
  return unowned ? [store, unowned] : [store]
}

/**
 * How many pages have edits in this browser that the server does not have yet, for the current
 * user. A copy that cannot be read counts too: its edits are not lost either. `open` has what
 * the sessions open in this tab know (`openSessionsUnsynced`), which wins over their copies.
 */
export async function countUnsyncedCopies(
  open: ReadonlyMap<string, boolean> = new Map(),
): Promise<number> {
  const unsynced = new Set([...open].filter(([, edited]) => edited).map(([id]) => id))
  const copies = []
  for (const store of storesOfUser()) {
    for (const id of await store.keys()) {
      if (open.has(id)) continue
      try {
        const copy = await store.get(id, true)
        if (copy) copies.push(copy)
      } catch (error) {
        console.warn(`mkdocseditor: could not read the stored copy of ${id}`, error)
        unsynced.add(id)
      }
    }
  }
  for (const store of storesOfUser()) {
    for (const key of await store.keptKeys()) {
      const documentId = typedCopyOf(key)
      if (documentId === null || unsynced.has(documentId)) continue
      // what another tab left beside the copy of the page
      const copy = await store.get(key)
      if (copy) copies.push({ ...copy, documentId })
    }
  }
  if (copies.length > 0) {
    const A = await loadAutomerge()
    for (const copy of copies) {
      try {
        const doc = A.load<DocContent>(copy.bytes)
        if (!sameHeads(A.getHeads(doc), copy.serverHeads)) unsynced.add(copy.documentId)
      } catch (error) {
        console.warn(`mkdocseditor: could not read the stored copy of ${copy.documentId}`, error)
        unsynced.add(copy.documentId)
      }
    }
  }
  return unsynced.size
}

/** A copy of a page set aside in this browser, with its text. */
export interface KeptCopyText {
  key: string
  savedAt: number
  /** Null for a damaged copy, which no browser can show; its `bytes` may still be of use. */
  text: string | null
  bytes: Uint8Array
}

/**
 * The copies of `documentId` that were set aside for the current user: edits a new version of the
 * page could not take in, or that the server refused from this account. The newest first.
 *
 * What a tab typed beside the copy of the page is not one of them while that tab is open, or while
 * the page still takes it in: `takesIn` is the epoch of such text (`SessionStatus.takesIn`).
 */
export async function keptCopiesOf(
  documentId: string,
  takesIn?: string | null,
): Promise<KeptCopyText[]> {
  const store = getOfflineStore()
  const copies: KeptCopy[] = []
  for (const copy of await keptCopies(store, currentAccount(), documentId)) {
    if (copy.typed && (takesIn === undefined || copy.epoch === takesIn)) continue
    if (copy.typed && (await store.isClaimed(copy.key))) continue
    copies.push(copy)
  }
  if (copies.length === 0) return []
  const A = await loadAutomerge()
  const texts: KeptCopyText[] = []
  for (const copy of copies) {
    let text: string | null = null
    try {
      text = A.load<DocContent>(copy.bytes).content
    } catch (error) {
      console.warn(`mkdocseditor: could not read the kept copy ${copy.key}`, error)
    }
    texts.push({ key: copy.key, savedAt: copy.savedAt, text, bytes: copy.bytes })
  }
  return texts
}

/** Deletes a copy from `keptCopiesOf`. */
export async function discardKeptCopy(documentId: string, key: string): Promise<void> {
  await getOfflineStore().delete(key)
  announceTexts(documentId)
}
