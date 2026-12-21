import { useAuthStore } from '@/stores/auth'
import { usePagesStore } from '@/stores/pages'
import { useSearchHistoryStore } from '@/stores/searchHistory'
import { useTreeStore } from '@/stores/tree'
import { useUploadsStore } from '@/stores/uploads'
import { accountKey } from '@/sync/account'
import { openSessionsUnsynced } from '@/sync'
import { countUnsyncedCopies } from '@/sync/localCopies'
import { wikiCopy } from '@/sync/wikiCopy'

import { plural } from '@/services/names'
import { clearSearchHistory } from '@/sync/searchHistory'
import { clearViews } from '@/sync/viewMemory'

/**
 * What waits in this browser for the signed-in account: "3 pages and 2 files will sync at your
 * next sign-in.", or '' when nothing does. A sign-out keeps it all (`docs/offline-resources.md`
 * of the backend, section 16); this only tells the user.
 */
export async function unsyncedAtSignOut(): Promise<string> {
  const uploads = useUploadsStore()
  await uploads.refresh()
  // a refused file waits for the user, not for the next sign-in
  const files = uploads.records.filter((r) => r.state !== 'rejected').length
  let pages = 0
  try {
    pages = await countUnsyncedCopies(openSessionsUnsynced())
  } catch (error) {
    console.warn('mkdocseditor: could not count the unsynced pages', error)
  }
  const parts = [pages > 0 ? plural(pages, 'page') : '', files > 0 ? plural(files, 'file') : '']
  const what = parts.filter(Boolean).join(' and ')
  return what ? `${what} will sync at your next sign-in.` : ''
}

/**
 * Signs out on purpose. This also removes what search and browsing keep on this device, because it
 * may be a shared one. Unsaved edits stay in the offline store for the next sign-in.
 */
export async function signOut(): Promise<void> {
  // read before the user is gone
  const copy = wikiCopy()
  const account = accountKey()
  // searches not sent yet would be lost: one last try, but a sign-out must not hang on it
  const history = useSearchHistoryStore()
  await Promise.race([history.sync(), new Promise((resolve) => setTimeout(resolve, 3000))])
  await useAuthStore().logout()
  useTreeStore().reset()
  usePagesStore().reset()
  clearSearchHistory(account)
  history.reset()
  clearViews(account)
  await copy.clear()
}
