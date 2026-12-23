import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import { plural } from '@/services/names'
import { useLocalPagesStore } from '@/stores/localPages'
import { useUploadsStore } from '@/stores/uploads'

/**
 * What other accounts left in this browser and the server does not have: pages, folders and files.
 * Only counted, never registered or sent, and dropped behind a warning
 * (`docs/offline-resources.md` of the backend, section 16).
 */
export const useForeignItemsStore = defineStore('foreignItems', () => {
  const pages = useLocalPagesStore()
  const uploads = useUploadsStore()

  const count = computed(() => pages.foreign.length + uploads.foreign.length)
  /** "2 pages, 1 folder and 3 files", or '' without any. */
  const what = computed(() => {
    const folders = pages.foreign.filter((r) => r.type === 'section').length
    const parts = [
      [pages.foreign.length - folders, 'page'] as const,
      [folders, 'folder'] as const,
      [uploads.foreign.length, 'file'] as const,
    ]
      .filter(([n]) => n > 0)
      .map(([n, name]) => plural(n, name))
    return parts.length < 2
      ? parts.join('')
      : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
  })
  /** "2 files of another account are waiting in this browser.", or ''. */
  const text = computed(() =>
    count.value === 0
      ? ''
      : `${what.value} of another account ${count.value === 1 ? 'is' : 'are'} waiting in this browser.`,
  )

  /** Whether the confirmation for dropping them shows. */
  const discarding = ref(false)

  async function discard(): Promise<void> {
    await pages.discardForeign()
    await uploads.discardForeign()
  }

  return { count, what, text, discarding, discard }
})
