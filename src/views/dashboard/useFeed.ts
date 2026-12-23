import { ref, shallowRef, watch } from 'vue'

import { useApi } from '@/api'
import { feedQuery } from '@/api/client'
import type { FeedEntry, FeedFilter } from '@/api'
import { serverFeatures } from '@/services/serverFeatures'
import { useLiveStore } from '@/stores/live'

const PAGE_SIZE = 30

export interface FeedOptions {
  /** What the server keeps (`feed-filters`); none for the whole feed. */
  filter?: () => FeedFilter
  /** On a server without `feed-filters`: the entries that are shown of the whole feed. */
  withoutFilters?: (entry: FeedEntry) => boolean
}

const keepAll = (): boolean => true

/**
 * The feed of changes, newest first, a page at a time. When the server says it changed, the
 * first page is fetched again and replaces the entries it overlaps: an editing session that went
 * on moves back to the top. Another filter loads the feed anew.
 */
export function useFeed(options: FeedOptions = {}) {
  const entries = shallowRef<FeedEntry[]>([])
  const next = ref<string | null>(null)
  /** Null until the first answer; false on a server without a feed. */
  const available = ref<boolean | null>(null)
  /** The server filters the feed (`feed-filters`); null until known. */
  const filterable = ref<boolean | null>(null)
  const loading = ref(false)
  const error = ref<unknown>(null)
  let generation = 0
  /** The filter the entries were loaded with, as its query. */
  let loadedWith: string | null = null

  async function serverFilters(): Promise<boolean> {
    try {
      filterable.value = (await serverFeatures()).includes('feed-filters')
    } catch {
      // asked again with the next load
      return false
    }
    return filterable.value
  }

  /** The filter to send, if any, and which entries of the answer are shown. */
  async function request(): Promise<{ filter?: FeedFilter; keep: (e: FeedEntry) => boolean }> {
    if (!options.filter) return { keep: keepAll }
    if (await serverFilters()) return { filter: options.filter(), keep: keepAll }
    return { keep: options.withoutFilters ?? keepAll }
  }

  async function refresh(): Promise<void> {
    const mine = ++generation
    loading.value = true
    try {
      const { filter, keep } = await request()
      const key = JSON.stringify(filter ? feedQuery(filter) : [])
      const page = await useApi().getFeed(undefined, PAGE_SIZE, filter)
      if (mine !== generation) return
      available.value = page !== null
      if (!page) return
      const ids = new Set(page.entries.map((e) => e.id))
      const last = page.entries.at(-1)
      const oldest = last && Date.parse(last.time)
      // the older entries that were loaded already stay, unless the first page has them now or
      // they were loaded with another filter. Times are compared as numbers (as text, `.12Z` comes
      // after `.123Z`), and one of the same millisecond may be on either side: it stays.
      const older =
        page.next === null || oldest === undefined || key !== loadedWith
          ? []
          : entries.value.filter((e) => !ids.has(e.id) && Date.parse(e.time) <= oldest)
      loadedWith = key
      entries.value = [...page.entries.filter(keep), ...older]
      if (older.length === 0) next.value = page.next
      error.value = null
    } catch (e) {
      if (mine === generation) error.value = e
    } finally {
      if (mine === generation) loading.value = false
    }
  }

  async function loadMore(): Promise<void> {
    if (!next.value || loading.value) return
    const mine = ++generation
    loading.value = true
    try {
      const { filter, keep } = await request()
      const page = await useApi().getFeed(next.value, PAGE_SIZE, filter)
      if (mine !== generation || !page) return
      const known = new Set(entries.value.map((e) => e.id))
      entries.value = [...entries.value, ...page.entries.filter((e) => !known.has(e.id) && keep(e))]
      next.value = page.next
      error.value = null
    } catch (e) {
      if (mine === generation) error.value = e
    } finally {
      if (mine === generation) loading.value = false
    }
  }

  const live = useLiveStore()
  watch(
    () => live.feedVersion,
    () => {
      if (available.value !== false) void refresh()
    },
  )
  const filter = options.filter
  if (filter) {
    watch(
      () => JSON.stringify(feedQuery(filter())),
      () => {
        if (available.value === null || filterable.value !== true) return
        // the entries of the last filter are not what is asked for now
        entries.value = []
        next.value = null
        void refresh()
      },
    )
  }

  return { entries, next, available, filterable, loading, error, refresh, loadMore }
}

export type Feed = ReturnType<typeof useFeed>
