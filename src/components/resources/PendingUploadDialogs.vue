<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import type { ResourceModel } from '@/api'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import { plural } from '@/services/names'
import { useNotifyStore } from '@/stores/notify'
import { useTreeStore } from '@/stores/tree'
import { useUploadsStore } from '@/stores/uploads'

/**
 * The confirmations of `useUploadsStore`, once for the whole app: giving up the upload of a file,
 * and dropping the files other accounts left in this browser.
 */
const uploads = useUploadsStore()
const tree = useTreeStore()
const notify = useNotifyStore()
const route = useRoute()
const router = useRouter()

/** Kept while the dialog closes, so its text does not change on the way out. */
const shown = ref<ResourceModel | null>(null)
watch(
  () => uploads.cancelling,
  (resource) => {
    if (resource) shown.value = resource
  },
)
const cancelOpen = computed({
  get: () => uploads.cancelling !== null,
  set: (open: boolean) => {
    if (!open) uploads.cancelling = null
  },
})
const cancelText = computed(() => {
  const resource = shown.value
  if (!resource) return ''
  if (resource.pending?.replaces)
    return `The new version of “${resource.name}” is not on the server yet. It is removed from this browser and lost; the server keeps the version it has.`
  return `“${resource.name}” is not on the server yet. It is removed from this browser and lost; links to it in pages stay and show as not found.`
})

async function cancel(): Promise<void> {
  const resource = shown.value
  const reservationId = resource?.pending?.reservationId
  if (!resource || !reservationId) return
  // leave the file's page first: it is gone afterwards
  if (route.name === 'resource' && route.params.id === resource.id && !resource.pending?.replaces) {
    const parent = tree.parentOf(resource.id)?.id
    await router.replace(
      parent && parent !== tree.root?.id
        ? { name: 'section', params: { id: parent } }
        : { name: 'files' },
    )
  }
  try {
    await uploads.cancel(reservationId)
    notify.success(`Cancelled the upload of “${resource.name}”`)
  } catch (error) {
    notify.error(error, 'Cancelling the upload failed', () => void cancel())
  }
}

const discardOpen = computed({
  get: () => uploads.discarding,
  set: (open: boolean) => void (uploads.discarding = open),
})
const discardText = computed(() => {
  const count = uploads.foreign.length
  return `${plural(count, 'file')} that another account added in this browser ${count === 1 ? 'is' : 'are'} not uploaded yet. Discarding ${count === 1 ? 'it' : 'them'} deletes ${count === 1 ? 'it' : 'them'} here: ${count === 1 ? 'it is' : 'they are'} not uploaded and will be lost for that account.`
})

async function discard(): Promise<void> {
  try {
    await uploads.discardForeign()
  } catch (error) {
    notify.error(error, 'Discarding the files failed', () => void discard())
  }
}
</script>

<template>
  <ConfirmDialog
    v-model="cancelOpen"
    title="Cancel the upload?"
    :text="cancelText"
    confirm-text="Cancel upload"
    danger
    @confirm="cancel"
  />
  <ConfirmDialog
    v-model="discardOpen"
    title="Discard the files of another account?"
    :text="discardText"
    confirm-text="Discard"
    danger
    @confirm="discard"
  />
</template>
