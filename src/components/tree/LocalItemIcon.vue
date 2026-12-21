<script setup lang="ts">
import { mdiCloudAlertOutline, mdiCloudOffOutline } from '@mdi/js'
import { computed } from 'vue'

import type { DocumentModel, SectionModel } from '@/api'
import { localLabel } from '@/services/localItems'
import { useLocalPagesStore } from '@/stores/localPages'

/**
 * Marks a page or folder of this browser that the server does not have yet, with its state as
 * tooltip (`docs/offline-resources.md` section 7), and a page whose latest text is only here.
 * Nothing for other pages and folders.
 */
const props = withDefaults(defineProps<{ item: DocumentModel | SectionModel; size?: string }>(), {
  size: 'small',
})

const failed = computed(() => props.item.local?.state === 'rejected')
const localPages = useLocalPagesStore()
const label = computed(() => {
  if (props.item.local && props.item.local.state !== 'done') return localLabel(props.item.local)
  if (localPages.incomplete.has(props.item.id)) return 'The latest text is not on the server yet'
  return props.item.local ? localLabel(props.item.local) : ''
})
</script>

<template>
  <v-icon
    v-if="label"
    v-tooltip:top="label"
    :icon="failed ? mdiCloudAlertOutline : mdiCloudOffOutline"
    :color="failed ? 'error' : 'warning'"
    :size="size"
    :aria-label="label"
    data-testid="local-icon"
  />
</template>
