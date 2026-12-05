import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SearchHistoryChanges, SearchHistoryEntry } from '@/api'
import { loadHistory, pendingChanges } from '@/sync/searchHistory'
import { user } from '@/test/fixtures'

const syncSearchHistory = vi.fn<(changes: SearchHistoryChanges) => Promise<SearchHistoryEntry[]>>()
const serverInfo = vi.fn()
vi.mock('@/api', async (original) => ({
  ...(await original<object>()),
  useApi: () => ({ syncSearchHistory }),
  useAuthApi: () => ({ serverInfo }),
}))

import { useAuthStore } from './auth'
import { useLiveStore } from './live'
import { useSearchHistoryStore } from './searchHistory'

const entry = (term: string, usedAt = '2026-12-05T10:00:00Z') => ({ term, usedAt })

describe('search history store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    syncSearchHistory.mockReset()
    syncSearchHistory.mockResolvedValue([])
    serverInfo.mockReset()
    serverInfo.mockResolvedValue({ features: ['search-history'] })
    useAuthStore().signedIn(user({ id: 'anna' }))
  })
  afterEach(() => localStorage.clear())

  it('syncs at start, shows a search at once and sends it', async () => {
    syncSearchHistory.mockResolvedValueOnce([entry('vom Handy')])
    const history = useSearchHistoryStore()
    await flushPromises()
    expect(syncSearchHistory).toHaveBeenCalledWith({})
    expect(history.terms).toEqual(['vom Handy'])

    let answer!: (entries: SearchHistoryEntry[]) => void
    syncSearchHistory.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    history.remember('apfel')
    expect(history.terms).toEqual(['apfel', 'vom Handy'])
    await flushPromises()
    const sent = syncSearchHistory.mock.lastCall![0]
    expect(sent.entries?.map((e) => e.term)).toEqual(['apfel'])
    answer([entry('apfel', sent.entries![0]!.usedAt), entry('vom Handy')])
    await flushPromises()
    expect(history.terms).toEqual(['apfel', 'vom Handy'])
    expect(pendingChanges(loadHistory('anna'))).toEqual({})
  })

  it('keeps the outbox when the server cannot be reached', async () => {
    const history = useSearchHistoryStore()
    await flushPromises()
    syncSearchHistory.mockRejectedValueOnce(new TypeError('offline'))
    history.forget('alt')
    await flushPromises()
    expect(pendingChanges(loadHistory('anna')).deleted?.map((d) => d.term)).toEqual(['alt'])
  })

  it('syncs again when the server says the history changed', async () => {
    useSearchHistoryStore()
    await flushPromises()
    syncSearchHistory.mockResolvedValueOnce([entry('anderswo')])
    useLiveStore().searchHistoryVersion++
    await flushPromises()
    expect(syncSearchHistory).toHaveBeenCalledTimes(2)
    expect(useSearchHistoryStore().terms).toEqual(['anderswo'])
  })

  it('never sends the outbox of one account in the session of another', async () => {
    const history = useSearchHistoryStore()
    await flushPromises()
    let answer!: (entries: SearchHistoryEntry[]) => void
    syncSearchHistory.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    history.remember('von anna')
    await flushPromises()
    // a kiosk switches to Ben while Anna's sync runs
    useAuthStore().signedIn(user({ id: 'ben', username: 'ben' }))
    await flushPromises()
    answer([entry('von ben')])
    await flushPromises()
    for (const [changes] of syncSearchHistory.mock.calls.slice(2))
      expect(changes.entries ?? []).toEqual([])
    expect(history.terms).not.toContain('von anna')
    // Anna's search waits for her next session
    expect(pendingChanges(loadHistory('anna')).entries?.map((e) => e.term)).toEqual(['von anna'])
  })

  it('keeps the history on this device on a server without one', async () => {
    serverInfo.mockResolvedValue({ features: [] })
    const history = useSearchHistoryStore()
    history.remember('lokal')
    await flushPromises()
    expect(syncSearchHistory).not.toHaveBeenCalled()
    expect(history.terms).toEqual(['lokal'])
  })
})
