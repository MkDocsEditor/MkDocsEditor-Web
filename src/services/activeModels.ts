import { readonly, ref } from 'vue'

/**
 * Which 3D viewers of the page are open. Browsers give a page about 16 WebGL contexts and drop
 * the oldest beyond that, so only a few viewers draw at a time: opening one more closes the one
 * opened first. The others show their still.
 */

export const MAX_ACTIVE_MODELS = 2

const active = ref<string[]>([])

/** The keys of the open viewers, the one opened last at the end. */
export const activeModels = readonly(active)

export function openModel(key: string): void {
  const next = active.value.filter((k) => k !== key)
  next.push(key)
  active.value = next.slice(-MAX_ACTIVE_MODELS)
}

export function closeModel(key: string): void {
  if (active.value.includes(key)) active.value = active.value.filter((k) => k !== key)
}
