import { useAuthStore } from '@/stores/auth'
import { usePagesStore } from '@/stores/pages'
import { useSearchHistoryStore } from '@/stores/searchHistory'
import { useTreeStore } from '@/stores/tree'
import { accountKey } from '@/sync/account'
import { wikiCopy } from '@/sync/wikiCopy'

import { clearSearchHistory } from '@/sync/searchHistory'
import { clearViews } from '@/sync/viewMemory'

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
