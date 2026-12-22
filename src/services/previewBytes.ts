import type { ResourceModel } from '@/api'

import { resourceKind } from './icons'
import { isModel, isScad } from './models'
import { shownFromUrl } from './resourceUrls'
import { MAX_STL_BYTES, isStl } from './stl'

/**
 * Text files up to this size stay in memory once they were open, like pictures. The page shows
 * only the start of a larger one, so its bytes are not kept.
 */
export const MAX_KEPT_TEXT = 5 * 1024 * 1024

/** What the page of a file loads to show it, beside a rendered OpenSCAD model. */
export function previewOf(resource: ResourceModel): 'model' | 'text' | 'url' | 'none' {
  if (isModel(resource) && !isScad(resource)) return 'model'
  if (resourceKind(resource) === 'text') return 'text'
  return shownFromUrl(resource) ? 'url' : 'none'
}

/**
 * Whether opening the page of a file brings its bytes into this tab and keeps them. Of other
 * files (archives, large models and texts) only a download does.
 */
export function openingKeepsBytes(resource: ResourceModel): boolean {
  switch (previewOf(resource)) {
    case 'model':
      return isStl(resource) && resource.filesize <= MAX_STL_BYTES
    case 'text':
      return resource.filesize <= MAX_KEPT_TEXT
    case 'url':
      return true
    case 'none':
      return false
  }
}
