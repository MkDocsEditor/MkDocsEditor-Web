import { shallowReactive } from 'vue'

import { useApi } from '@/api'
import type { ResourceModel } from '@/api'
import type { Progress } from '@/api/client'

/** Per resource, its object URL per version. */
const cache = new Map<string, Map<string, Promise<string>>>()

/** The versions whose bytes are here, as `<id> <version>`: a view can follow it. */
const loaded = shallowReactive(new Set<string>())

type ResourceRef = Pick<ResourceModel, 'id' | 'modtime' | 'filesize' | 'pending'>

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
    ? `local ${resource.pending.reservationId}`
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
 * replaced file is downloaded again. URLs of older versions stay valid until `clear`: something
 * may still show or download them. `onProgress` only hears of a download that starts with this
 * call.
 */
export function resourceObjectUrl(resource: ResourceRef, onProgress?: Progress): Promise<string> {
  const { id } = resource
  const version = versionOf(resource)
  let versions = cache.get(id)
  if (!versions) cache.set(id, (versions = new Map()))
  let url = versions.get(version)
  if (!url) {
    url = resourceBlob(resource, onProgress).then((blob) => URL.createObjectURL(blob))
    versions.set(version, url)
    const current = () => cache.get(id)?.get(version) === url
    url.then(
      () => {
        if (current()) loaded.add(`${id} ${version}`)
      },
      () => {
        if (current()) versions.delete(version)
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
  return cache.get(resource.id)?.get(versionOf(resource))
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
  let versions = cache.get(resource.id)
  if (!versions) cache.set(resource.id, (versions = new Map()))
  const version = versionOf(resource)
  if (versions.has(version)) return
  versions.set(version, Promise.resolve(URL.createObjectURL(blob)))
  loaded.add(`${resource.id} ${version}`)
}

/** Lets go of the object URL of a file of this browser: it is uploaded, or given up. */
export function forgetLocalUrl(reservationId: string): void {
  const version = `local ${reservationId}`
  for (const [id, versions] of cache) {
    const url = versions.get(version)
    if (!url) continue
    versions.delete(version)
    loaded.delete(`${id} ${version}`)
    void url
      .then((u) => URL.revokeObjectURL(u))
      .catch((error: unknown) => {
        // nothing to revoke: its bytes never loaded
        console.warn('mkdocseditor: a local file did not load', error)
      })
    if (versions.size === 0) cache.delete(id)
  }
}

/** Forgets cached URLs (on logout). */
export function clearResourceUrls(id?: string): void {
  const ids = id === undefined ? [...cache.keys()] : [id]
  for (const key of ids) {
    for (const url of cache.get(key)?.values() ?? []) {
      void url.then((u) => URL.revokeObjectURL(u)).catch(() => undefined)
    }
    for (const version of cache.get(key)?.keys() ?? []) loaded.delete(`${key} ${version}`)
    cache.delete(key)
  }
}
