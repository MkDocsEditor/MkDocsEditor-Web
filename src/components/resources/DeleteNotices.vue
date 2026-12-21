<script setup lang="ts">
import { mdiClose } from '@mdi/js'

import { listNames } from '@/services/names'
import { useDeletesStore } from '@/stores/deletes'
import type { QueuedDelete } from '@/sync/deletes'

/**
 * Files deleted while the server could not be reached that stayed (`docs/offline-resources.md` of
 * the backend, section 12): someone changed them meanwhile, or more pages link to them now. Nothing
 * was deleted; the notice can delete them anyway, until it is closed.
 */
const deletes = useDeletesStore()

function text(record: QueuedDelete): string {
  const name = record.path.split('/').pop() ?? record.path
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
        Delete anyway
      </v-btn>
    </v-card-actions>
  </v-card>
</template>
