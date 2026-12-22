<script setup lang="ts">
import { mdiClose } from '@mdi/js'

import { downloadResource } from '@/composables/downloadResource'
import { rejectionText } from '@/services/pendingUploads'
import { pendingResource, useUploadsStore } from '@/stores/uploads'
import type { StagedUpload } from '@/sync/uploadQueue'

/**
 * Files of this browser the server refused (`docs/offline-resources.md` of the backend, sections
 * 12 and 13), one notice each until the user acts or closes it. The file stays either way, listed
 * as failed in its folder.
 */
const uploads = useUploadsStore()

function name(record: StagedUpload): string {
  return pendingResource(record).name
}

function text(record: StagedUpload): string {
  if (record.reason === 'page-deleted')
    return record.linked?.length
      ? `The page “${name(record)}” was added to is gone, but another page links to it.`
      : `No page uses “${name(record)}” any more.`
  return `“${name(record)}” could not be uploaded: ${rejectionText(record.reason, record.message)}.`
}

/** Refused for good, or nothing to try again with. */
function canRetry(record: StagedUpload): boolean {
  if (record.reason === 'page-deleted') return !!record.linked?.length
  return !['foreign-actor', 'lost'].includes(record.reason ?? '')
}
</script>

<template>
  <v-card
    v-for="record in uploads.notices"
    :key="record.reservationId"
    class="mb-2"
    elevation="3"
    data-testid="upload-notice"
  >
    <v-card-text class="d-flex align-start ga-2 pb-0">
      <span class="flex-grow-1 text-body-medium">{{ text(record) }}</span>
      <v-btn
        :icon="mdiClose"
        size="x-small"
        variant="text"
        aria-label="Close"
        data-testid="upload-notice-close"
        @click="uploads.dismiss(record.reservationId)"
      />
    </v-card-text>
    <v-card-actions class="flex-wrap">
      <v-btn
        v-if="canRetry(record)"
        size="small"
        data-testid="upload-notice-retry"
        @click="uploads.retry(record.reservationId)"
      >
        Try again
      </v-btn>
      <v-btn size="small" @click="downloadResource(pendingResource(record))">
        Save file elsewhere
      </v-btn>
      <v-btn
        size="small"
        color="error"
        data-testid="upload-notice-discard"
        @click="uploads.askCancel(pendingResource(record))"
      >
        {{ record.reason === 'page-deleted' ? 'Discard…' : 'Cancel upload…' }}
      </v-btn>
    </v-card-actions>
  </v-card>
</template>
