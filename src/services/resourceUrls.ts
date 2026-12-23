import { shallowReactive } from 'vue'

import { useApi } from '@/api'
import type { ResourceModel } from '@/api'
import type { Progress } from '@/api/client'

import { resourceKind } from './icons'

interface CachedVersions {
  /** The object URL per version, in the order they were asked for. */
  urls: Map<string, Promise<string>>
  /** How many versions of the server stay, once the newest of them has loaded. */
  keep: number
  /** Who still needs the older versions (`holdVersions`). */
  holds: number
}

const cache = new Map<string, CachedVersions>()

/** URLs of older versions, which go a moment later: a download of one may be about to start. */
const retired = new Map<string, ReturnType<typeof setTimeout>>()
const REVOKE_DELAY_MS = 10_000

const LOCAL = 'local '

/** The versions whose bytes are here, as `<id> <version>`: a view can follow it. */
const loaded = shallowReactive(new Set<string>())

type ResourceRef = Pick<ResourceModel, 'id' | 'name' | 'kind' | 'modtime' | 'filesize' | 'pending'>

/** Whether a file is shown straight from its object URL, as a picture, PDF, video or sound. */
export function shownFromUrl(resource: Pick<ResourceModel, 'name' | 'kind'>): boolean {
  return ['image', 'pdf', 'video', 'audio'].includes(resourceKind(resource))
}

function entryOf(resource: ResourceRef): CachedVersions {
  let entry = cache.get(resource.id)
  if (!entry) {
    // a view may still show the version before
    entry = { urls: new Map(), keep: shownFromUrl(resource) ? 2 : 1, holds: 0 }
    cache.set(resource.id, entry)
  }
  return entry
}

/** Revokes the URL of an older version a moment after it loaded. */
function retire(url: Promise<string>): void {
  url
    .then((u) => {
      const timer = setTimeout(() => {
        retired.delete(u)
        URL.revokeObjectURL(u)
      }, REVOKE_DELAY_MS)
      retired.set(u, timer)
    })
    .catch((error: unknown) => {
      // nothing to revoke: its bytes never loaded
      console.warn('mkdocseditor: an older version of a file did not load', error)
    })
}

/**
 * Lets go of the versions before the newest one that loaded, except the ones to keep. Staged
 * versions are no part of it: they go with their upload (`forgetLocalUrl`), and until then the
 * server's version stays, which a cancel shows again.
 */
function prune(id: string): void {
  const entry = cache.get(id)
  if (!entry || entry.holds > 0) return
  const versions = [...entry.urls.keys()].filter((version) => !version.startsWith(LOCAL))
  const newest = versions.map((version) => loaded.has(`${id} ${version}`)).lastIndexOf(true)
  for (const version of versions.slice(0, Math.max(0, newest + 1 - entry.keep))) {
    const url = entry.urls.get(version)!
    entry.urls.delete(version)
    loaded.delete(`${id} ${version}`)
    retire(url)
  }
}

/**
 * Keeps every version of a file while something may still need an older one, like a question about
 * the version the user saw. Call what it returns when that is over.
 */
export function holdVersions(resource: ResourceRef): () => void {
  const entry = entryOf(resource)
  entry.holds++
  let held = true
  return () => {
    if (!held) return
    held = false
    entry.holds--
    if (cache.get(resource.id) === entry) prune(resource.id)
  }
}

/** The bytes of files that are only in this browser (staged uploads); see `setLocalBytes`. */
let localBytes: ((resource: ResourceRef) => Promise<Blob | undefined>) | null = null

/**
 * Where the bytes of a file that is not on the server yet (`pending`) come from: the uploads
 * store. Such files are never downloaded.
 */
export function setLocalBytes(source: typeof localBytes): void {
  localBytes = source
}

/** The cache key of a file's bytes: the version, or the staged file. */
function versionOf(resource: ResourceRef): string {
  return resourceVersion(resource)
}

/**
 * Changes when the file's content may have changed (replaced by an upload or on disk, or a new
 * version of it is staged in this browser).
 */
export function resourceVersion(
  resource: Pick<ResourceModel, 'modtime' | 'filesize' | 'pending'>,
): string {
  return resource.pending
    ? `${LOCAL}${resource.pending.reservationId}`
    : `${resource.modtime} ${resource.filesize}`
}

/**
 * The bytes of a resource: from this browser for a file that is not on the server yet, else
 * downloaded (not cached). `onProgress` hears of the download.
 */
export function resourceBlob(resource: ResourceRef, onProgress?: Progress): Promise<Blob> {
  if (!resource.pending) return useApi().getResourceContent(resource.id, onProgress)
  return (localBytes?.(resource) ?? Promise.resolve(undefined)).then((blob) => {
    if (!blob) throw new Error('The file is not in this browser any more.')
    return blob
  })
}

/**
 * Object URL for a resource's content. Resources need auth, so `<img src>` cannot point at the
 * backend directly. URLs are cached per resource and version (modification time and size), so a
 * replaced file is downloaded again. Once a newer version loaded, older ones go: at once for
 * files whose bytes are only read, one version later for those a view shows (`shownFromUrl`).
 * `onProgress` only hears of a download that starts with this call.
 */
export function resourceObjectUrl(resource: ResourceRef, onProgress?: Progress): Promise<string> {
  const { id } = resource
  const version = versionOf(resource)
  const { urls } = entryOf(resource)
  let url = urls.get(version)
  if (!url) {
    url = resourceBlob(resource, onProgress).then((blob) => URL.createObjectURL(blob))
    urls.set(version, url)
    const current = () => cache.get(id)?.urls.get(version) === url
    url.then(
      () => {
        if (!current()) return
        loaded.add(`${id} ${version}`)
        prune(id)
      },
      () => {
        if (current()) urls.delete(version)
      },
    )
  }
  return url
}

/**
 * The object URL of a resource's content if it is downloaded already (or on its way), without
 * downloading it.
 */
export function cachedResourceObjectUrl(resource: ResourceRef): Promise<string> | undefined {
  return cache.get(resource.id)?.urls.get(versionOf(resource))
}

/** The bytes behind an object URL. */
export async function objectUrlBlob(url: string): Promise<Blob> {
  return (await fetch(url)).blob()
}

/** Whether the bytes of a resource are in this tab, in the version it has now. */
export function isResourceLoaded(resource: ResourceRef): boolean {
  return loaded.has(`${resource.id} ${versionOf(resource)}`)
}

/**
 * Keeps bytes that are here already, of a file that just arrived on the server: the preview
 * switches from the staged file to the server's without downloading it again and without a flicker.
 */
export function seedResourceUrl(resource: ResourceRef, blob: Blob): void {
  const { urls } = entryOf(resource)
  const version = versionOf(resource)
  if (urls.has(version)) return
  urls.set(version, Promise.resolve(URL.createObjectURL(blob)))
  loaded.add(`${resource.id} ${version}`)
  prune(resource.id)
}

/** Lets go of the object URL of a file of this browser: it is uploaded, or given up. */
export function forgetLocalUrl(reservationId: string): void {
  const version = `${LOCAL}${reservationId}`
  for (const [id, { urls, holds }] of cache) {
    const url = urls.get(version)
    if (!url) continue
    urls.delete(version)
    loaded.delete(`${id} ${version}`)
    void url
      .then((u) => URL.revokeObjectURL(u))
      .catch((error: unknown) => {
        // nothing to revoke: its bytes never loaded
        console.warn('mkdocseditor: a local file did not load', error)
      })
    if (urls.size === 0 && holds === 0) cache.delete(id)
  }
}

/** Forgets cached URLs (on logout). */
export function clearResourceUrls(): void {
  for (const { urls } of cache.values())
    for (const url of urls.values())
      void url.then((u) => URL.revokeObjectURL(u)).catch(() => undefined)
  cache.clear()
  loaded.clear()
  for (const [url, timer] of retired) {
    clearTimeout(timer)
    URL.revokeObjectURL(url)
  }
  retired.clear()
}
