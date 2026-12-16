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

/** Downloads and reads a model. Throws `ModelError` for a model that cannot be shown. */
export async function fetchModel(resource: ResourceModel, onProgress?: Progress): Promise<Mesh> {
  const direct = isStl(resource)
  if (direct && resource.filesize > MAX_STL_BYTES) {
    throw new ModelError('The model is too large to show here.', 'too-large')
  }
  let blob: Blob
  try {
    blob =
      resource.model === true
        ? await useApi().getResourceModel(resource.id, onProgress)
        : await useApi().getResourceContent(resource.id, onProgress)
  } catch (error) {
    if (error instanceof ApiError && error.status === 422) {
      throw new ModelError(error.message, 'render')
    }
    throw error
  }
  if (blob.size > MAX_STL_BYTES) {
    throw new ModelError('The model is too large to show here.', 'too-large')
  }
  try {
    return parseStl(await blob.arrayBuffer())
  } catch (error) {
    throw new ModelError(error instanceof Error ? error.message : String(error), 'unreadable')
  }
}

/** Models read lately, per resource and version: they are large, so only a few. */
const MAX_CACHED = 3
const cache = new Map<string, Promise<Mesh>>()

/** `fetchModel`, but a model opened again shortly after is not downloaded again. */
export function loadModel(resource: ResourceModel): Promise<Mesh> {
  const key = `${resource.id} ${resourceVersion(resource)}`
  let mesh = cache.get(key)
  if (mesh) {
    // the newest at the end
    cache.delete(key)
  } else {
    mesh = fetchModel(resource)
    mesh.catch(() => cache.delete(key))
  }
  cache.set(key, mesh)
  while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!)
  return mesh
}

/** Forgets the models read (on logout, and for tests). */
export function clearModels(): void {
  cache.clear()
}
