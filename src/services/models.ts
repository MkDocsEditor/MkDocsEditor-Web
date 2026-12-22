import { shallowReactive } from 'vue'

import { useApi } from '@/api'
import type { ResourceModel } from '@/api'
import { ApiError } from '@/api/client'
import type { Progress } from '@/api/client'

import { extensionOf } from './icons'
import { resourceVersion } from './resourceUrls'
import { MAX_STL_BYTES, isStl, parseStl } from './stl'
import type { Mesh } from './stl'

/**
 * 3D models of the wiki: STL files, and OpenSCAD files that the backend renders to STL. Older
 * backends know no models (`model`); their STL files are read as they are.
 */

type ModelFields = Pick<ResourceModel, 'name' | 'mimeType' | 'model'>

export function isScad(resource: Pick<ResourceModel, 'name' | 'mimeType'>): boolean {
  return resource.mimeType === 'application/x-openscad' || extensionOf(resource.name) === 'scad'
}

/** Whether a resource can be shown as a 3D model. */
export function isModel(resource: ModelFields): boolean {
  // an OpenSCAD file needs the backend to render it
  return resource.model === true || isStl(resource)
}

/**
 * Whether the backend renders the model from other files (OpenSCAD): it can change while the
 * file itself stays the same.
 */
export function rendered(resource: Pick<ResourceModel, 'name' | 'mimeType' | 'model'>): boolean {
  return resource.model === true && !isStl(resource)
}

/**
 * Changes when the model changes: the backend's `modelRevision`, else the version of the file
 * (which misses changes of the files an OpenSCAD file includes).
 */
export function modelRevision(
  resource: Pick<ResourceModel, 'modtime' | 'filesize' | 'modelRevision'>,
): string {
  return resource.modelRevision ?? resourceVersion(resource)
}

/** Why a model cannot be shown: too large, or the file is no model OpenSCAD can render. */
export class ModelError extends Error {
  constructor(
    message: string,
    readonly reason: 'too-large' | 'render' | 'unreadable',
  ) {
    super(message)
    this.name = 'ModelError'
  }
}

/** Downloads a model: STL bytes. Throws `ModelError` for a model that cannot be shown. */
async function fetchModelBytes(
  resource: ResourceModel,
  { onProgress, signal }: ModelLoadOptions,
): Promise<ArrayBuffer> {
  if (isStl(resource) && resource.filesize > MAX_STL_BYTES) {
    throw new ModelError('The model is too large to show here.', 'too-large')
  }
  let blob: Blob
  try {
    blob =
      resource.model === true
        ? await useApi().getResourceModel(resource.id, onProgress, signal)
        : await useApi().getResourceContent(resource.id, onProgress, signal)
  } catch (error) {
    if (error instanceof ApiError && error.status === 422) {
      throw new ModelError(error.message, 'render')
    }
    throw error
  }
  if (blob.size > MAX_STL_BYTES) {
    throw new ModelError('The model is too large to show here.', 'too-large')
  }
  return blob.arrayBuffer()
}

function parseModel(bytes: ArrayBuffer): Mesh {
  try {
    return parseStl(bytes)
  } catch (error) {
    throw new ModelError(error instanceof Error ? error.message : String(error), 'unreadable')
  }
}

export interface ModelLoadOptions {
  onProgress?: Progress
  /** Stops the download, when the model is not wanted any more. */
  signal?: AbortSignal
}

/**
 * The files of models read lately, per resource and version, so that a model opened again is
 * not downloaded again. The files, not what is read from them: a viewer that closes frees its
 * model. At most this many bytes, the oldest go first.
 */
const MAX_CACHED_BYTES = 64 * 1024 * 1024
const cache = shallowReactive(new Map<string, ArrayBuffer>())

function remember(key: string, bytes: ArrayBuffer): void {
  cache.delete(key)
  // older revisions of the same model are not shown any more
  const id = key.slice(0, key.indexOf(' ') + 1)
  for (const old of [...cache.keys()]) if (old.startsWith(id)) cache.delete(old)
  if (bytes.byteLength > MAX_CACHED_BYTES) return
  cache.set(key, bytes)
  let total = 0
  for (const cached of cache.values()) total += cached.byteLength
  for (const [oldKey, oldBytes] of cache) {
    if (total <= MAX_CACHED_BYTES) break
    cache.delete(oldKey)
    total -= oldBytes.byteLength
  }
}

/**
 * Downloads and reads a model, or reads it again from the files read lately. Throws
 * `ModelError` for a model that cannot be shown. An aborted download is not kept.
 */
export async function loadModel(
  resource: ResourceModel,
  options: ModelLoadOptions = {},
): Promise<Mesh> {
  // An OpenSCAD render also changes with the files it includes, which its version does not
  // show: the browser asks again each time (ETag, `no-cache`), and gets a 304 when it is the same.
  // (with `modelRevision`, the revision says it). Without it (older backends), a change of an
  // included file shows when the viewer opens again, not in an open viewer: its revision did
  // not change, so it does not load again.
  if (rendered(resource) && resource.modelRevision === undefined) {
    return parseModel(await fetchModelBytes(resource, options))
  }
  const key = `${resource.id} ${modelRevision(resource)}`
  let bytes = cache.get(key)
  if (!bytes) bytes = await fetchModelBytes(resource, options)
  options.signal?.throwIfAborted()
  // the newest at the end
  remember(key, bytes)
  return parseModel(bytes)
}

/** The bytes of a model file read lately in the version it has now; not of a rendered model. */
export function loadedModelFile(resource: ResourceModel): ArrayBuffer | undefined {
  return isStl(resource) ? cache.get(`${resource.id} ${modelRevision(resource)}`) : undefined
}

/** Forgets the models read (on logout, and for tests). */
export function clearModels(): void {
  cache.clear()
}
