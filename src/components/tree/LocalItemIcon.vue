<script setup lang="ts">
import { mdiCloudAlertOutline, mdiCloudOffOutline } from '@mdi/js'
import { computed } from 'vue'

import type { DocumentModel, SectionModel } from '@/api'
import { localLabel } from '@/services/localItems'

/**
 * Marks a page or folder of this browser that the server does not have yet, with its state as
 * tooltip (`docs/offline-resources.md` section 7). Nothing for other pages and folders.
 */
const props = withDefaults(defineProps<{ item: DocumentModel | SectionModel; size?: string }>(), {
  size: 'small',
})

const failed = computed(() => props.item.local?.state === 'rejected')
const label = computed(() => (props.item.local ? localLabel(props.item.local) : ''))
</script>

<template>
  <v-icon
    v-if="item.local"
    v-tooltip:top="label"
    :icon="failed ? mdiCloudAlertOutline : mdiCloudOffOutline"
    :color="failed ? 'error' : 'warning'"
    :size="size"
    :aria-label="label"
    data-testid="local-icon"
  />
</template>
