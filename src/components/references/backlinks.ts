import { computed, ref, watch } from 'vue'
import type { ComputedRef, Ref } from 'vue'

import { ApiError, useApi } from '@/api'
import type { Backlink, ItemRef, ItemType } from '@/api'
import { ITEM_LABELS } from '@/services/names'

/** References grouped by the page they come from, in text order. */
export interface SourceGroup<T> {
  source: ItemRef
  links: T[]
}

export function groupBySource<T extends { source: ItemRef }>(
  references: readonly T[],
): SourceGroup<T>[] {
  const groups = new Map<string, SourceGroup<T>>()
  for (const link of references) {
    const group = groups.get(link.source.id)
    if (group) group.links.push(link)
    else groups.set(link.source.id, { source: link.source, links: [link] })
  }
  return [...groups.values()]
}

export function linesLabel(links: readonly Backlink[]): string {
  const lines = [...new Set(links.map((l) => l.line))]
  return lines.length === 1 ? `line ${lines[0]}` : `lines ${lines.join(', ')}`
}

/**
 * The pages that link to an item from outside it (for a folder: not its own pages), or null
 * when the backend cannot tell (older backend, offline).
 */
async function externalBacklinks(type: ItemType, id: string): Promise<Backlink[] | null> {
  try {
    return (await useApi().getBacklinks(type, id)).filter((l) => !l.internal)
  } catch (error) {
    if (error instanceof ApiError) return null
    throw error
  }
}

/** "3 pages link to this file; those links will break." or '' */
export function breakWarning(backlinks: readonly Backlink[] | null, what: string): string {
  if (!backlinks || backlinks.length === 0) return ''
  const pages = new Set(backlinks.map((l) => l.source.id)).size
  return `${pages === 1 ? '1 page links' : `${pages} pages link`} to this ${what}; ${
    backlinks.length === 1 ? 'that link' : 'those links'
  } will break.`
}

/**
 * The pages that link to `target` from outside it, loaded whenever the target changes; null while
 * loading and when the server cannot tell.
 */
export function useExternalBacklinks(
  target: () => { type: ItemType; id: string } | null | undefined,
): Ref<Backlink[] | null> {
  const backlinks = ref<Backlink[] | null>(null)
  watch(target, async (item) => {
    backlinks.value = null
    if (!item) return
    const links = await externalBacklinks(item.type, item.id).catch(() => null)
    if (target()?.id === item.id) backlinks.value = links
  })
  return backlinks
}

/** The warning for deleting `target` (see `breakWarning`), loaded whenever the target changes. */
export function useBreakWarning(
  target: () => { type: ItemType; id: string } | null | undefined,
  backlinks: Ref<Backlink[] | null> = useExternalBacklinks(target),
): ComputedRef<string> {
  return computed(() => {
    const item = target()
    return item ? breakWarning(backlinks.value, ITEM_LABELS[item.type]) : ''
  })
}

/**
 * The pages that link to files (or pages, `type`), loaded once per id on first ask, for notices that compare
 * versions: `pagesOf` gives their paths, `pageIdsOf` their ids. Both are undefined while loading
 * and null when the server cannot tell.
 */
export function useLinkingPages(type: ItemType = 'resource'): {
  pagesOf(id: string): string[] | null | undefined
  pageIdsOf(id: string): string[] | null | undefined
} {
  const pages = ref(new Map<string, { id: string; path: string }[] | null>())
  const asked = new Set<string>()
  function load(id: string): { id: string; path: string }[] | null | undefined {
    if (!asked.has(id)) {
      asked.add(id)
      externalBacklinks(type, id)
        .catch((error: unknown) => {
          console.warn('mkdocseditor: could not load the pages linking to an item', error)
          return null
        })
        .then((links) => {
          const found = new Map((links ?? []).map((l) => [l.source.id, l.source.path]))
          const list = links && [...found].map(([page, path]) => ({ id: page, path }))
          pages.value = new Map(pages.value).set(id, list)
        })
        .catch((error: unknown) => console.warn('mkdocseditor: linking pages', error))
    }
    return pages.value.has(id) ? pages.value.get(id) : undefined
  }
  return {
    pagesOf: (id) => {
      const list = load(id)
      return list && list.map((p) => p.path)
    },
    pageIdsOf: (id) => {
      const list = load(id)
      return list && list.map((p) => p.id)
    },
  }
}

/** "Linked from Kitchen/index.md, Garden.md", "No page links to it", or '' while unknown. */
export function linkedFromLabel(paths: readonly string[] | null | undefined): string {
  if (!paths) return ''
  if (paths.length === 0) return 'No page links to it'
  return `Linked from ${paths.join(', ')}`
}
