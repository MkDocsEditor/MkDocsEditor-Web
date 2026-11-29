import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'

import type { FeedEntry, FeedPage } from '@/api'

import type { FeedFilter } from '@/api'

const getFeed =
  vi.fn<(before?: string, limit?: number, filter?: FeedFilter) => Promise<FeedPage | null>>()
const features = vi.fn<() => Promise<readonly string[]>>()
vi.mock('@/api', () => ({ useApi: () => ({ getFeed }) }))
vi.mock('@/services/serverFeatures', () => ({ serverFeatures: () => features() }))

import { useLiveStore } from '@/stores/live'

import { useFeed } from './useFeed'

const at = (id: string, minute: number): FeedEntry => ({
  id,
  time: `2026-11-06T10:${String(minute).padStart(2, '0')}:00Z`,
  kind: 'edited',
  itemType: 'document',
  path: `${id}.md`,
  authors: [],
})

describe('useFeed', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    getFeed.mockReset()
    features.mockReset().mockResolvedValue([])
  })

  it('loads older pages, and a changed first page moves an entry back to the top', async () => {
    const feed = useFeed()
    getFeed.mockResolvedValueOnce({ entries: [at('c', 30), at('b', 20)], next: 'p2' })
    await feed.refresh()
    getFeed.mockResolvedValueOnce({ entries: [at('a', 10)], next: null })
    await feed.loadMore()
    expect(getFeed).toHaveBeenLastCalledWith('p2', 30, undefined)
    expect(feed.entries.value.map((e) => e.id)).toEqual(['c', 'b', 'a'])
    expect(feed.next.value).toBeNull()

    // someone went on editing "a": the server says so, and the first page has it again
    getFeed.mockResolvedValueOnce({ entries: [at('a', 40), at('c', 30)], next: 'p2' })
    useLiveStore().feedVersion++
    await nextTick()
    await vi.waitFor(() => expect(feed.entries.value.map((e) => e.id)).toEqual(['a', 'c', 'b']))
  })

  it('knows a server without a feed', async () => {
    const feed = useFeed()
    getFeed.mockResolvedValueOnce(null)
    await feed.refresh()
    expect(feed.available.value).toBe(false)
    useLiveStore().feedVersion++
    await nextTick()
    expect(getFeed).toHaveBeenCalledTimes(1)
  })

  it('sends the filter to a server with filters, and loads anew when it changes', async () => {
    features.mockResolvedValue(['feed-filters'])
    const filter = ref<FeedFilter>({ exists: true, kinds: ['edited'] })
    const feed = useFeed({ filter: () => filter.value, withoutFilters: () => false })
    getFeed.mockResolvedValueOnce({ entries: [at('c', 30)], next: 'p2' })
    await feed.refresh()
    expect(getFeed).toHaveBeenLastCalledWith(undefined, 30, { exists: true, kinds: ['edited'] })
    // the server filtered: everything it gives is shown
    expect(feed.entries.value.map((e) => e.id)).toEqual(['c'])
    expect(feed.filterable.value).toBe(true)

    getFeed.mockResolvedValueOnce({ entries: [at('b', 20)], next: null })
    filter.value = { exists: true, kinds: ['moved'] }
    await nextTick()
    await vi.waitFor(() => expect(feed.entries.value.map((e) => e.id)).toEqual(['b']))
    expect(getFeed).toHaveBeenLastCalledWith(undefined, 30, { exists: true, kinds: ['moved'] })
    expect(feed.next.value).toBeNull()
  })

  it('shows what it should of the whole feed of a server without filters', async () => {
    const feed = useFeed({
      filter: () => ({ exists: true }),
      withoutFilters: (entry) => entry.documentId != null,
    })
    getFeed.mockResolvedValueOnce({
      entries: [{ ...at('here', 30), documentId: 'd1' }, at('gone', 20)],
      next: 'p2',
    })
    await feed.refresh()
    expect(getFeed).toHaveBeenLastCalledWith(undefined, 30, undefined)
    expect(feed.entries.value.map((e) => e.id)).toEqual(['here'])
    expect(feed.filterable.value).toBe(false)
    getFeed.mockResolvedValueOnce({ entries: [at('gone too', 10)], next: null })
    await feed.loadMore()
    expect(feed.entries.value.map((e) => e.id)).toEqual(['here'])
  })
})
