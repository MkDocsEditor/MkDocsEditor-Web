<script setup lang="ts">
import { mdiClose } from '@mdi/js'

import type { ResourceModel } from '@/api'
import ResourceThumb from '@/components/resources/ResourceThumb.vue'
import { linkedFromLabel, useLinkingPages } from '@/components/references/backlinks'
import { formatSize } from '@/services/icons'
import { listNames } from '@/services/names'
import { formatWhen } from '@/services/time'
import { useDeletesStore } from '@/stores/deletes'
import { useTreeStore } from '@/stores/tree'
import type { QueuedDelete } from '@/sync/deletes'

/**
 * Files deleted while the server could not be reached that stayed (`docs/offline-resources.md` of
 * the backend, section 12): someone changed them meanwhile, or more pages link to them now. Nothing
 * was deleted; the notice can delete them anyway, until it is closed. Deletes the server refused
 * otherwise get a notice to try again.
 */
const deletes = useDeletesStore()
const tree = useTreeStore()
const { pagesOf } = useLinkingPages()

/** The file as it is now, for its picture, size and time. */
function current(record: QueuedDelete): ResourceModel | undefined {
  const item = tree.get(record.resourceId)
  return item?.type === 'resource' ? item : undefined
}

/** Size and time of the version the user deleted, as far as known. */
function deletedDetails(record: QueuedDelete): string {
  return [
    record.size !== undefined ? formatSize(record.size) : '',
    record.modtime ? formatWhen(record.modtime) : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

function text(record: QueuedDelete): string {
  const name = record.path.split('/').pop() ?? record.path
  if (record.state === 'error')
    return `“${name}” could not be deleted: ${record.message ?? 'the server refused it'}.`
  if (record.conflict === 'changed')
    return `“${name}” was changed since you deleted it, so it was not deleted.`
  const pages = listNames((record.newBacklinks ?? []).map((p) => p.path))
  return `More pages link to “${name}” now (${pages}), so it was not deleted.`
}
</script>

<template>
  <v-card
    v-for="record in deletes.notices"
    :key="record.key"
    class="mb-2"
    elevation="3"
    data-testid="delete-notice"
  >
    <v-card-text class="d-flex align-start ga-2 pb-0">
      <span class="flex-grow-1 text-body-medium" data-testid="delete-notice-text">
        {{ text(record) }}
      </span>
      <v-btn
        :icon="mdiClose"
        size="x-small"
        variant="text"
        aria-label="Close"
        data-testid="delete-notice-close"
        @click="deletes.keep(record.key)"
      />
    </v-card-text>
    <div
      v-if="record.state === 'conflict' && record.conflict === 'changed'"
      class="delete-notice__versions px-4 pt-2 text-body-small"
      data-testid="delete-notice-versions"
    >
      <div>
        <div class="font-weight-medium">The version you deleted</div>
        <div class="text-medium-emphasis">{{ deletedDetails(record) || 'Unknown size' }}</div>
      </div>
      <div data-testid="delete-notice-now">
        <ResourceThumb v-if="current(record)" :resource="current(record)!" :size="64" />
        <div class="font-weight-medium">Now</div>
        <div v-if="current(record)" class="text-medium-emphasis">
          {{ formatSize(current(record)!.filesize) }} · changed
          {{ formatWhen(current(record)!.modtime) }}
        </div>
      </div>
    </div>
    <div
      v-if="pagesOf(record.resourceId) !== undefined"
      class="px-4 pt-1 text-body-small text-medium-emphasis"
      data-testid="delete-notice-links"
    >
      {{ linkedFromLabel(pagesOf(record.resourceId)) }}
    </div>
    <v-card-actions class="flex-wrap">
      <v-btn size="small" data-testid="delete-notice-keep" @click="deletes.keep(record.key)">
        Keep it
      </v-btn>
      <v-btn
        size="small"
        color="error"
        data-testid="delete-notice-delete"
        @click="deletes.deleteNow(record.key)"
      >
        {{ record.state === 'error' ? 'Try again' : 'Delete anyway' }}
      </v-btn>
    </v-card-actions>
  </v-card>
</template>

<style scoped>
.delete-notice__versions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--app-space-4);
}
</style>
