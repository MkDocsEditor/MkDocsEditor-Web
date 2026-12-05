import { defineStore } from 'pinia'
import { ref, watch } from 'vue'

import { useApi, useAuthApi } from '@/api'
import { accountKey, currentAccount } from '@/sync/account'
import {
  confirmSync,
  loadHistory,
  pendingChanges,
  recordClear,
  recordDeletion,
  recordSearch,
  termsOf,
} from '@/sync/searchHistory'
import type { StoredHistory } from '@/sync/searchHistory'

import { useLiveStore } from './live'

/**
 * The search terms of the signed-in account (docs/search-history.md of the backend). The copy on
 * this device is shown at once and changed at once; a server with `search-history` gets the
 * changes when it can be reached, and its answer replaces the copy. Without that feature the
 * history stays on this device, as before.
 */
export const useSearchHistoryStore = defineStore('searchHistory', () => {
  const terms = ref<string[]>([])
  /** Whether the server keeps the history; null until known. */
  let available: boolean | null = null
  let running: Promise<void> | null = null
  let again = false

  function show(history: StoredHistory): void {
    terms.value = termsOf(history)
  }

  /** Shows the copy of the account signed in now, for example after a kiosk switched users. */
  function refresh(): void {
    show(loadHistory(accountKey()))
  }

  async function serverKeepsHistory(): Promise<boolean> {
    if (available === null) {
      try {
        const info = await useAuthApi().serverInfo()
        available = info.features?.includes('search-history') === true
      } catch {
        return false // asked again with the next sync
      }
    }
    return available
  }

  async function syncOnce(): Promise<void> {
    // a server without login has no accounts to keep a history for
    if (currentAccount() === null || !(await serverKeepsHistory())) return
    const account = accountKey()
    const sent = pendingChanges(loadHistory(account))
    let answer
    try {
      answer = await useApi().syncSearchHistory(sent)
    } catch {
      return // the outbox stays for the next try
    }
    // another account signed in meanwhile: the answer may be theirs, and the outbox is resent
    if (accountKey() !== account) return
    show(confirmSync(account, sent, answer))
  }

  /**
   * Sends the changes of this device and takes the history of the server. One sync at a time; a
   * call during one runs another after it, and resolves when that is done.
   */
  function sync(): Promise<void> {
    if (running) {
      again = true
      return running
    }
    running = (async () => {
      try {
        do {
          again = false
          await syncOnce()
        } while (again)
      } finally {
        running = null
      }
    })()
    return running
  }

  function remember(term: string): void {
    show(recordSearch(accountKey(), term))
    void sync()
  }

  function forget(term: string): void {
    show(recordDeletion(accountKey(), term))
    void sync()
  }

  function clear(): void {
    show(recordClear(accountKey()))
    void sync()
  }

  // at start, for each account that signs in (a kiosk acts for one user after another), on the
  // event of the server and after every connect
  const live = useLiveStore()
  watch(
    () => accountKey(),
    () => {
      refresh()
      void sync()
    },
    { immediate: true },
  )
  watch(
    () => live.searchHistoryVersion,
    () => void sync(),
  )

  /** After a sign-out: the next server or account is asked again. */
  function reset(): void {
    available = null
    terms.value = []
  }

  return { terms, refresh, sync, remember, forget, clear, reset }
})
