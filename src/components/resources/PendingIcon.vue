<script setup lang="ts">
import { mdiCloudAlertOutline, mdiCloudUploadOutline } from '@mdi/js'
import { computed } from 'vue'

import type { ResourceModel } from '@/api'
import { useUploadsStore } from '@/stores/uploads'

/** Marks a file that is not on the server yet; its state as tooltip. Nothing for other files. */
const props = withDefaults(defineProps<{ resource: ResourceModel; size?: string }>(), {
  size: 'small',
})

const uploads = useUploadsStore()
const failed = computed(() => props.resource.pending?.state === 'rejected')
</script>

<template>
  <v-icon
    v-if="resource.pending"
    v-tooltip:top="uploads.label(resource)"
    :icon="failed ? mdiCloudAlertOutline : mdiCloudUploadOutline"
    :color="failed ? 'error' : 'info'"
    :size="size"
    :aria-label="uploads.label(resource)"
    data-testid="pending-icon"
  />
</template>
