import type { DocumentModel, LocalItem, ResourceModel, SectionModel, TreeItem } from '@/api'
import { isExternalUrl } from '@/services/linkPath'
import type { LinkTarget } from '@/services/linkPath'

export interface TreeIndex {
  items: Map<string, TreeItem>
  parents: Map<string, string>
}

/** Builds lookup maps (id to item, id to parent section id) for a section tree. */
export function indexTree(root: SectionModel): TreeIndex {
  const items = new Map<string, TreeItem>()
  const parents = new Map<string, string>()
  const visit = (section: SectionModel) => {
    items.set(section.id, section)
    for (const child of [...section.documents, ...section.resources]) {
      items.set(child.id, child)
      parents.set(child.id, section.id)
    }
    for (const sub of section.subsections) {
      parents.set(sub.id, section.id)
      visit(sub)
    }
  }
  visit(root)
  return { items, parents }
}

/** Sections from the root down to (and including) the parent of the given item. */
export function ancestorsOf(index: TreeIndex, id: string): SectionModel[] {
  const chain: SectionModel[] = []
  let current = index.parents.get(id)
  while (current !== undefined) {
    const section = index.items.get(current)
    if (section?.type !== 'section') break
    chain.unshift(section)
    current = index.parents.get(current)
  }
  return chain
}

/** The file name of an item in the docs folder (documents get `.md`). */
function fileNameOf(item: TreeItem): string {
  return item.type === 'document' ? `${item.name}.md` : item.name
}

/**
 * Path of an item relative to the docs folder (`docs/references.md` section 1). Newer backends
 * send it; for older ones it is built from the names of the sections above.
 */
export function pathOf(index: TreeIndex, id: string): string {
  const item = index.items.get(id)
  if (!item) return ''
  if (item.path !== undefined) return item.path
  if (!index.parents.has(id)) return '' // the root section
  return [
    ...ancestorsOf(index, id)
      .slice(1)
      .map((s) => s.name),
    fileNameOf(item),
  ].join('/')
}

/** The index document of a section: `index.md`, else `README.md` (as MkDocs does). */
export function indexDocumentOf(section: SectionModel): DocumentModel | undefined {
  if (section.index !== undefined) return section.documents.find((d) => d.id === section.index)
  return (
    section.documents.find((d) => d.name === 'index') ??
    section.documents.find((d) => d.name === 'README')
  )
}

/** Input of the link path algorithm for an item. */
export function linkTargetOf(index: TreeIndex, item: TreeItem): LinkTarget {
  const path = pathOf(index, item.id)
  if (item.type !== 'section') return { type: item.type, path }
  const doc = indexDocumentOf(item)
  return { type: 'section', path, index: doc ? pathOf(index, doc.id) : '' }
}

export interface SearchHit {
  item: DocumentModel | SectionModel | ResourceModel
  /** Names of the sections above the item, without the root. */
  path: string[]
}

/** `text` for comparing: without case and accents. */
export function normalize(text: string): string {
  return text.toLocaleLowerCase('en').normalize('NFD').replace(/[̀-ͯ]/g, '')
}

/** Finds items whose name contains every word of the query (case and accent insensitive). */
export function searchTree(
  index: TreeIndex,
  query: string,
  limit = 50,
  title: (item: TreeItem) => string = (item) => item.name,
): SearchHit[] {
  const words = normalize(query).split(/\s+/).filter(Boolean)
  if (words.length === 0) return []
  const rank = { document: 0, section: 1, resource: 2 }
  const hits: SearchHit[] = []
  for (const item of index.items.values()) {
    if (!index.parents.has(item.id)) continue // the root itself
    const name = `${normalize(item.name)}\n${normalize(title(item))}`
    if (!words.every((w) => name.includes(w))) continue
    hits.push({
      item,
      path: ancestorsOf(index, item.id)
        .slice(1)
        .map((s) => s.name),
    })
  }
  hits.sort(
    (a, b) =>
      rank[a.item.type] - rank[b.item.type] || title(a.item).localeCompare(title(b.item), 'en'),
  )
  return hits.slice(0, limit)
}

/**
 * Resolves a relative link from a page in `section` (as written in markdown) to a tree item.
 * Handles `./`, `../`, URL encoding, `#fragments`, `.md` files, and MkDocs directory URLs
 * (`../Other/` for `Other.md` or `Other/index.md`). Returns undefined for absolute URLs.
 */
export function resolveRelative(
  index: TreeIndex,
  section: SectionModel,
  href: string,
): TreeItem | undefined {
  if (isExternalUrl(href) || href.startsWith('#')) return undefined
  const path = href.split(/[?#]/)[0] ?? ''
  if (path === '') return undefined
  let segments: string[]
  try {
    segments = path.split('/').map((s) => decodeURIComponent(s))
  } catch {
    return undefined
  }
  let current: SectionModel | undefined = section
  if (path.startsWith('/')) {
    current = ancestorsOf(index, section.id)[0] ?? section
    segments = segments.slice(1)
  }
  const directoryUrl = segments.at(-1) === ''
  if (directoryUrl) segments.pop()
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!
    const last = i === segments.length - 1
    if (segment === '.' || segment === '') continue
    if (segment === '..') {
      const parentId = index.parents.get(current.id)
      const parent = parentId === undefined ? undefined : index.items.get(parentId)
      if (parent?.type !== 'section') return undefined
      current = parent
      continue
    }
    if (last && !directoryUrl) {
      const doc = current.documents.find((d) => `${d.name}.md` === segment)
      if (doc) return doc
      const resource = current.resources.find((r) => r.name === segment)
      if (resource) return resource
    }
    const sub: SectionModel | undefined = current.subsections.find((s) => s.name === segment)
    if (sub) {
      current = sub
      continue
    }
    if (last && directoryUrl) return current.documents.find((d) => d.name === segment)
    return undefined
  }
  if (directoryUrl) return current.documents.find((d) => d.name === 'index') ?? current
  return current
}

/**
 * The path in the wiki a relative link of a page in the folder at `folderPath` points to
 * (`Kitchen/photo.jpg`), without fragment and query; null for web addresses, anchors and links
 * out of the wiki.
 */
export function linkedPath(folderPath: string, href: string): string | null {
  if (isExternalUrl(href) || href.startsWith('#')) return null
  const path = href.split(/[?#]/)[0] ?? ''
  if (path === '') return null
  const parts = path.startsWith('/') || !folderPath ? [] : folderPath.split('/')
  for (const raw of path.split('/')) {
    let segment: string
    try {
      segment = decodeURIComponent(raw)
    } catch {
      return null
    }
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (parts.length === 0) return null
      parts.pop()
    } else parts.push(segment)
  }
  return parts.join('/')
}

export function sortByName<T extends { name: string }>(items: readonly T[]): T[] {
  return sortByText(items, (item) => item.name)
}

/** Sorted like names: case-insensitive, with numbers in their order (2 before 10). */
export function sortByText<T>(items: readonly T[], text: (item: T) => string): T[] {
  return [...items].sort((a, b) => text(a).localeCompare(text(b), 'en', { numeric: true }))
}

/**
 * The tree with files that are only on this device (`pending`) in their folders, by their `path`.
 * A file of the tree with the same name wins; a file whose folder is not in the tree is left out.
 * A new version of a file of the tree (`pending.replaces`) takes its place, with its id. The files
 * of `hidden` (deleted here, the server has not heard of it yet) are left out. Sections without
 * such files stay the same objects.
 */
export function withPendingResources(
  root: SectionModel | null,
  resources: readonly ResourceModel[],
  hidden: readonly { id: string; path: string }[] = [],
): SectionModel | null {
  if (!root || (resources.length === 0 && hidden.length === 0)) return root
  const folderOf = (path: string | undefined) => (path ?? '').split('/').slice(0, -1).join('/')
  const byFolder = new Map<string, ResourceModel[]>()
  for (const resource of resources) {
    const folder = folderOf(resource.path)
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), resource])
  }
  const hiddenIds = new Set(hidden.map((h) => h.id))
  const above = new Set<string>()
  for (const folder of [...byFolder.keys(), ...hidden.map((h) => folderOf(h.path))]) {
    const parts = folder ? folder.split('/') : []
    for (let i = 0; i <= parts.length; i++) above.add(parts.slice(0, i).join('/'))
  }
  const visit = (section: SectionModel, path: string): SectionModel => {
    if (!above.has(path)) return section
    const subsections = section.subsections.map((sub) =>
      // a folder of this browser may show elsewhere than its path says (`withLocalItems`)
      visit(sub, sub.local && sub.path ? sub.path : path ? `${path}/${sub.name}` : sub.name),
    )
    const pending = byFolder.get(path) ?? []
    const versions = new Map(
      pending.filter((r) => r.pending?.replaces).map((r) => [r.pending!.replaces!, r]),
    )
    const kept = section.resources
      .filter((r) => !hiddenIds.has(r.id))
      .map((r) => {
        const next = versions.get(r.id)
        return next
          ? {
              ...r,
              filesize: next.filesize,
              mimeType: next.mimeType ?? r.mimeType,
              pending: next.pending,
            }
          : r
      })
    const changed = kept.length !== section.resources.length || versions.size > 0
    const taken = new Set(kept.map((r) => r.name))
    const added = pending.filter((r) => !r.pending?.replaces && !taken.has(r.name))
    return {
      ...section,
      subsections,
      resources: added.length > 0 || changed ? [...kept, ...added] : section.resources,
    }
  }
  return visit(root, '')
}

/** A page or folder of this browser the server does not have yet, for `withLocalItems`. */
export interface LocalTreeItem {
  type: 'document' | 'section'
  id: string
  /** Relative to the docs folder: `Garten/Beete.md`, `Garten/Neu`. */
  path: string
  local: LocalItem
}

/** A page or folder of this browser as an item of the tree, empty as a folder. */
export function localTreeItem(item: LocalTreeItem): DocumentModel | SectionModel {
  const name = item.path.split('/').pop() ?? item.path
  const base = { id: item.id, path: item.path, local: item.local }
  return item.type === 'section'
    ? { ...base, type: 'section', name, index: '', subsections: [], documents: [], resources: [] }
    : {
        ...base,
        type: 'document',
        name: name.replace(/\.md$/i, ''),
        filesize: 0,
        modtime: '',
      }
}

/**
 * The tree with the pages and folders of this browser that the server does not have yet, in their
 * folders by their `path`; a folder of them may hold more of them. No page is ever left out, or
 * its text could not be reached: only an item whose id the tree has is, and a folder at a path
 * the tree has (which takes the local items below it). When the folder of an item was renamed,
 * moved or deleted, the item shows in the nearest folder above it that is there. Sections without
 * such items stay the same objects.
 */
export function withLocalItems(
  root: SectionModel | null,
  items: readonly LocalTreeItem[],
): SectionModel | null {
  if (!root || items.length === 0) return root
  const folderOf = (path: string) => path.split('/').slice(0, -1).join('/')
  /** The folder shown for a path: itself, or where the folder of this browser with it went. */
  const shownAt = new Map<string, string>()
  const pathOfId = new Map<string, string>()
  const collect = (section: SectionModel, path: string) => {
    shownAt.set(path, path)
    pathOfId.set(section.id, path)
    for (const document of section.documents) pathOfId.set(document.id, path)
    for (const sub of section.subsections) collect(sub, path ? `${path}/${sub.name}` : sub.name)
  }
  collect(root, '')
  const shown: LocalTreeItem[] = []
  for (const item of items) {
    const known = pathOfId.get(item.id)
    if (item.type === 'document') {
      if (known === undefined) shown.push(item)
    } else if (!shownAt.has(item.path)) {
      shownAt.set(item.path, known ?? item.path)
      if (known === undefined) shown.push(item)
    }
  }
  const byFolder = new Map<string, LocalTreeItem[]>()
  const above = new Set<string>([''])
  for (const item of shown) {
    let folder = folderOf(item.path)
    while (!shownAt.has(folder)) folder = folderOf(folder)
    const target = shownAt.get(folder)!
    byFolder.set(target, [...(byFolder.get(target) ?? []), item])
    for (let path = target; path; path = folderOf(path)) above.add(path)
  }
  const visit = (section: SectionModel, path: string): SectionModel => {
    if (!above.has(path)) return section
    const local = (byFolder.get(path) ?? []).map(localTreeItem)
    const folders = local.filter((i) => i.type === 'section')
    const pages = local.filter((i) => i.type === 'document')
    return {
      ...section,
      subsections: [
        ...section.subsections.map((sub) => visit(sub, path ? `${path}/${sub.name}` : sub.name)),
        // their path, not where they show: what is in them goes by it
        ...folders.map((folder) => visit(folder, folder.path!)),
      ],
      documents: pages.length > 0 ? [...section.documents, ...pages] : section.documents,
    }
  }
  return visit(root, '')
}
