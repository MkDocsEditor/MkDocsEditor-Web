import { defineStore } from 'pinia'
import { computed, ref, shallowRef } from 'vue'

import { ApiError, useApi } from '@/api'
import type { DocumentModel, ResourceModel, SectionModel, TreeItem } from '@/api'
import type { LinkTarget } from '@/services/linkPath'
import { wikiCopy } from '@/sync/wikiCopy'
import type { WikiCopy } from '@/sync/wikiCopy'

import {
  ancestorsOf,
  indexTree,
  linkTargetOf,
  pathOf,
  linkedPath,
  resolveRelative,
  searchTree,
  withLocalItems,
  withPendingResources,
} from '@/services/treeIndex'
import type { LocalTreeItem, SearchHit, TreeIndex } from '@/services/treeIndex'
import { trimEndOf, trimStartOf } from '@/trim'

/**
 * The section/document/resource tree of the wiki: the server's, with the files of this browser
 * that are not on the server yet (`setPending`) in their folders.
 */
/** The links of a page, for `resolve` (`pageLinks`). */
export interface PageLinks {
  documentId: string
  /** The wiki paths it links to. */
  linked: ReadonlySet<string>
}

export const useTreeStore = defineStore('tree', () => {
  /** The tree as the server sent it (or as it was stored). */
  const serverRoot = shallowRef<SectionModel | null>(null)
  /** Files of this browser that are not on the server yet, with their path. */
  const pendingResources = shallowRef<readonly ResourceModel[]>([])
  /** Files deleted in this browser that the server has not heard of yet: left out. */
  const hiddenResources = shallowRef<readonly { id: string; path: string }[]>([])
  /** Pages and folders of this browser that are not on the server yet, with their path. */
  const localItems = shallowRef<readonly LocalTreeItem[]>([])
  const root = computed<SectionModel | null>({
    // local folders first: files of this browser may be in them
    get: () =>
      withPendingResources(
        withLocalItems(serverRoot.value, localItems.value),
        pendingResources.value,
        hiddenResources.value,
      ),
    set: (value) => (serverRoot.value = value),
  })
  const loading = ref(false)
  const error = ref<unknown>(null)
  /** When the tree was last loaded, as milliseconds; null until it was. */
  const lastSync = ref<number | null>(null)
  /** When the request started whose tree this is: it has what the server created before. */
  const loadedFrom = ref<number | null>(null)
  const index = computed<TreeIndex>(() =>
    root.value ? indexTree(root.value) : { items: new Map(), parents: new Map() },
  )

  let pending: Promise<void> | null = null
  /** Goes up on `reset`: a load still running then belongs to the previous account. */
  let generation = 0

  /** Without an answer from the server, the stored tree is better than nothing. */
  async function restore(failure: unknown, copy: WikiCopy, current: number): Promise<void> {
    if (serverRoot.value) return
    if (!(failure instanceof ApiError) || !(failure.isNetworkError || failure.status >= 500)) return
    const stored = await copy.tree()
    if (!stored || serverRoot.value || current !== generation) return
    serverRoot.value = stored.root
    lastSync.value = stored.syncedAt
  }

  /** Loads the tree. Concurrent calls share one request. */
  function load(): Promise<void> {
    pending ??= (async () => {
      const current = generation
      const copy = wikiCopy()
      loading.value = true
      const startedAt = Date.now()
      try {
        const loaded = await useApi().getTree()
        if (current !== generation) return
        serverRoot.value = loaded
        loadedFrom.value = startedAt
        error.value = null
        lastSync.value = Date.now()
        void copy.putTree({ root: loaded, syncedAt: lastSync.value })
      } catch (e) {
        if (current !== generation) return
        error.value = e
        await restore(e, copy, current)
        throw e
      } finally {
        if (current === generation) {
          loading.value = false
          pending = null
        }
      }
    })()
    return pending
  }

  async function ensureLoaded(): Promise<void> {
    if (!serverRoot.value) await load()
  }

  function get(id: string): TreeItem | undefined {
    return index.value.items.get(id)
  }

  function section(id: string): SectionModel | undefined {
    const item = get(id)
    return item?.type === 'section' ? item : undefined
  }

  function document(id: string): DocumentModel | undefined {
    const item = get(id)
    return item?.type === 'document' ? item : undefined
  }

  function parentOf(id: string): SectionModel | undefined {
    const parentId = index.value.parents.get(id)
    return parentId === undefined ? undefined : section(parentId)
  }

  function ancestors(id: string): SectionModel[] {
    return ancestorsOf(index.value, id)
  }

  /** A file of this browser the server placed elsewhere than its links say. */
  interface Placed {
    id: string
    reservationId: string
    /** Where the server put it. */
    path: string
    /** The pages this browser wrote its links into. */
    documentIds: readonly string[]
  }

  /** Files of this browser the server placed elsewhere, by the path their links were written with. */
  const requestedPaths = computed(() => {
    const paths = new Map<string, Placed>()
    for (const resource of pendingResources.value) {
      const pending = resource.pending
      if (pending?.requestedPath)
        paths.set(pending.requestedPath, {
          id: resource.id,
          reservationId: pending.reservationId,
          path: resource.path ?? '',
          documentIds: pending.documentIds ?? [],
        })
    }
    return paths
  })
  /**
   * The wiki paths a page links to (`hrefs`, relative to its folder), for `resolve`: links this
   * browser wrote into it go to its own files the server placed elsewhere until the page links to
   * their new paths.
   */
  function pageLinks(documentId: string, hrefs: Iterable<string>): PageLinks {
    const linked = new Set<string>()
    if (requestedPaths.value.size > 0) {
      const folder = parentOf(documentId)
      const base = folder ? pathOf(index.value, folder.id) : ''
      for (const href of hrefs) {
        const path = linkedPath(base, href)
        if (path !== null) linked.add(path)
      }
    }
    return { documentId, linked }
  }

  /**
   * The item a link of a page in the folder `fromSectionId` points to. `page` (`pageLinks`): a
   * link this browser wrote into it, to a file the server placed elsewhere, goes to that file
   * until the server rewrote the page's links, even when another file has the old path.
   */
  function resolve(fromSectionId: string, href: string, page?: PageLinks): TreeItem | undefined {
    const from = section(fromSectionId)
    if (!from) return undefined
    const placed = requestedPaths.value
    const path = placed.size === 0 ? null : linkedPath(pathOf(index.value, from.id), href)
    if (path !== null && page) {
      const own = placed.get(path)
      if (own && own.documentIds.includes(page.documentId) && !page.linked.has(own.path))
        return index.value.items.get(own.id)
    }
    const found = resolveRelative(index.value, from, href)
    if (found || path === null) return found
    // a link to a file of this browser at the path it asked for, before the server rewrote it
    const file = placed.get(path)
    return file === undefined ? undefined : index.value.items.get(file.id)
  }

  function path(id: string): string {
    return pathOf(index.value, id)
  }

  /** The server answered elsewhere (a page synced): "Synced …" counts it like a load. */
  function markAnswered(): void {
    if (root.value) lastSync.value = Date.now()
  }

  /** The item at a path relative to the docs folder (as the feed names them), if there is one. */
  function byPath(path: string): TreeItem | undefined {
    const wanted = trimEndOf(trimStartOf(path, '/'), '/')
    for (const id of index.value.items.keys())
      if (pathOf(index.value, id) === wanted) return index.value.items.get(id)
    return undefined
  }

  /** A folder's path for sentences; the root has no path of its own. */
  function folderLabel(id: string): string {
    return path(id) || 'Wiki (top folder)'
  }

  function linkTarget(item: TreeItem): LinkTarget {
    return linkTargetOf(index.value, item)
  }

  /** Items whose name (or `title`, for example the name of a page as MkDocs shows it) matches. */
  function search(query: string, title?: (item: TreeItem) => string): SearchHit[] {
    return searchTree(index.value, query, undefined, title)
  }

  async function mutate<T>(action: () => Promise<T>): Promise<T> {
    const result = await action()
    await load()
    return result
  }

  const serverIds = computed(() =>
    serverRoot.value ? new Set(indexTree(serverRoot.value).items.keys()) : new Set<string>(),
  )

  /** Whether the server's tree has an item, whatever this browser adds to it. */
  function onServer(id: string): boolean {
    return serverIds.value.has(id)
  }

  const api = () => useApi()

  /** What `localItems` holds: the same items again leave the tree as it is. */
  let localKey = '[]'

  /** The pages and folders of this browser that the server does not have yet. */
  function setLocal(items: readonly LocalTreeItem[]): void {
    const key = JSON.stringify(items)
    if (key === localKey) return
    localKey = key
    localItems.value = items
  }

  /** What `hiddenResources` holds: the same files again leave the tree as it is. */
  let hiddenKey = '[]'

  /** The files deleted here that the server has not heard of yet, each with its `path`. */
  function setHidden(files: readonly { id: string; path: string }[]): void {
    const key = JSON.stringify(files)
    if (key === hiddenKey) return
    hiddenKey = key
    hiddenResources.value = files
  }

  /** The files of this browser that are not on the server yet, each with its `path`. */
  /** What `pendingResources` holds: the same files again leave the tree as it is. */
  let pendingKey = '[]'

  function setPending(resources: readonly ResourceModel[]): void {
    const key = JSON.stringify(resources)
    if (key === pendingKey) return
    pendingKey = key
    pendingResources.value = resources
  }

  function reset(): void {
    generation++
    pending = null
    loading.value = false
    serverRoot.value = null
    lastSync.value = null
    loadedFrom.value = null
    error.value = null
  }

  return {
    root,
    index,
    loading,
    error,
    lastSync,
    loadedFrom,
    load,
    ensureLoaded,
    get,
    section,
    document,
    parentOf,
    ancestors,
    path,
    byPath,
    markAnswered,
    folderLabel,
    linkTarget,
    search,
    resolve,
    pageLinks,
    reset,
    setPending,
    setHidden,
    setLocal,
    onServer,
    renameSection: (id: string, name: string) => mutate(() => api().renameSection(id, name)),
    deleteSection: (id: string, force = false) => mutate(() => api().deleteSection(id, force)),
    renameDocument: (id: string, name: string) => mutate(() => api().renameDocument(id, name)),
    deleteDocument: (id: string, force = false) => mutate(() => api().deleteDocument(id, force)),
    renameResource: (id: string, name: string) => mutate(() => api().renameResource(id, name)),
    deleteResource: (id: string) => mutate(() => api().deleteResource(id)),
  }
})
