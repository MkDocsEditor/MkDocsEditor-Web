import { useApi } from '@/api'
import type { ResourceModel } from '@/api'

import { resourceKind } from './icons'
import { modelRevision, rendered } from './models'
import { resourceObjectUrl, resourceVersion } from './resourceUrls'

/**
 * The backend's small pictures of resources (`thumbnail`): of images, and stills of 3D models.
 * Their object URLs are made here, one per resource, size and version (modification time and
 * file size). A newer version revokes the URL of the older one, logout all of them.
 */
const made = new Map<string, Promise<string>>()
/** Thumbnails that failed: images then show themselves, not asked for again. */
const failed = new Set<string>()

const keyOf = (resource: ResourceModel, size: number) =>
  `${resource.id} ${size} ${resource.model ? modelRevision(resource) : resourceVersion(resource)}`

function revoke(url: Promise<string>): void {
  void url.then((u) => URL.revokeObjectURL(u)).catch(() => undefined)
}

/**
 * The backend's thumbnail as an object URL. `fresh` asks again even with one there (the
 * browser revalidates it, a 304 when it is the same); the new URL takes the place of the old
 * one, which is revoked once the new one is there.
 */
function backendThumbnail(resource: ResourceModel, size: number, fresh = false): Promise<string> {
  const key = keyOf(resource, size)
  const known = made.get(key)
  if (known && !fresh) return known
  const url = useApi()
    .getResourceThumbnail(resource.id, size)
    .then((blob) => URL.createObjectURL(blob))
  made.set(key, url)
  url.then(
    () => {
      // asked again meanwhile: the newer one revokes this one when it is there
      if (made.get(key) !== url) return
      const prefix = `${resource.id} ${size} `
      for (const [old, oldUrl] of made) {
        // older versions of the same picture
        if (old !== key && old.startsWith(prefix)) {
          revoke(oldUrl)
          made.delete(old)
        }
      }
      if (known) revoke(known)
    },
    () => {
      // the one there before stays
      if (made.get(key) !== url) return
      if (known) made.set(key, known)
      else made.delete(key)
    },
  )
  return url
}

/**
 * Object URL of a small preview of a resource, or null when there is none (not an image). Uses
 * the backend's thumbnails when it offers them, else the image itself.
 */
export function thumbnailUrl(resource: ResourceModel, size = 256): Promise<string> | null {
  // another browser has the bytes of a file it still uploads
  if (resourceKind(resource) !== 'image' || resource.pending?.uploader) return null
  const key = keyOf(resource, size)
  // a new version only in this browser has no thumbnail on the server yet
  if (!resource.thumbnail || resource.pending || failed.has(key)) return resourceObjectUrl(resource)
  return backendThumbnail(resource, size).catch(() => {
    failed.add(key)
    return resourceObjectUrl(resource)
  })
}

/**
 * Object URL of a still of a 3D model, or null when the backend has none (`thumbnail`). A
 * failed one is asked for again next time: the backend may render it by then. The still of an
 * OpenSCAD file is asked for each time (a 304 when it is the same).
 */
export function modelStillUrl(resource: ResourceModel, size = 512): Promise<string> | null {
  // a still of an OpenSCAD render changes with its included files: asked again when shown
  if (!resource.thumbnail) return null
  // without `modelRevision`, a still of an OpenSCAD render may be older than its included files
  return backendThumbnail(resource, size, rendered(resource) && !resource.modelRevision)
}

/** Revokes and forgets all thumbnails (on logout). */
export function clearThumbnails(): void {
  for (const url of made.values()) revoke(url)
  made.clear()
  failed.clear()
}
