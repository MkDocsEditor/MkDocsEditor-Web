<script setup lang="ts">
import { mdiClose } from '@mdi/js'

import { localLabel } from '@/services/localItems'
import { useItemActionsStore } from '@/stores/itemActions'
import { useLocalPagesStore } from '@/stores/localPages'
import { useTreeStore } from '@/stores/tree'
import type { StagedPage } from '@/sync/pageQueue'

/**
 * Pages and folders of this browser the server refused (`docs/offline-resources.md` of the
 * backend, sections 7 and 13), one notice each until the user acts or closes it. The page stays
 * in this browser either way, with its text, listed as failed in its folder.
 */
const localPages = useLocalPagesStore()
const tree = useTreeStore()
const actions = useItemActionsStore()

const nameOf = (record: StagedPage) =>
  (record.path.split('/').pop() ?? record.path).replace(/\.md$/i, '')

function text(record: StagedPage): string {
  const what = record.type === 'section' ? 'folder' : 'page'
  if (record.reason === 'page-deleted')
    return `The ${what} “${nameOf(record)}” was deleted on the server since it was created here. Your text is still in this browser.`
  const why = localLabel({ ...record, state: 'rejected' }).replace(/^Failed: /, '')
  return `The ${what} “${nameOf(record)}” could not be created on the server: ${why}.`
}

/** Refused for good: trying again would get the same answer. */
function canRetry(record: StagedPage): boolean {
  return !['lost', 'foreign-actor', 'not-allowed'].includes(record.reason ?? '')
}

/** "Discard…" through the delete confirmation, which discards a page of this browser. */
function discard(record: StagedPage): void {
  const item = tree.get(record.reservationId)
  if (item) actions.remove(item)
}
</script>

<template>
  <v-card
    v-for="record in localPages.notices"
    :key="record.reservationId"
    class="mb-2"
    elevation="3"
    data-testid="local-page-notice"
  >
    <v-card-text class="d-flex align-start ga-2 pb-0">
      <span class="flex-grow-1 text-body-medium" data-testid="local-page-notice-text">
        {{ text(record) }}
      </span>
      <v-btn
        :icon="mdiClose"
        size="x-small"
        variant="text"
        aria-label="Close"
        data-testid="local-page-notice-close"
        @click="localPages.dismiss(record.reservationId)"
      />
    </v-card-text>
    <v-card-actions class="flex-wrap">
      <v-btn
        v-if="canRetry(record)"
        size="small"
        data-testid="local-page-notice-retry"
        @click="localPages.retry(record.reservationId)"
      >
        {{ record.reason === 'page-deleted' ? 'Create again' : 'Try again' }}
      </v-btn>
      <v-btn
        v-if="record.type === 'document'"
        size="small"
        :to="{ name: 'document', params: { id: record.reservationId } }"
      >
        Open
      </v-btn>
      <v-btn
        size="small"
        color="error"
        data-testid="local-page-notice-discard"
        @click="discard(record)"
      >
        Discard…
      </v-btn>
    </v-card-actions>
  </v-card>
</template>
