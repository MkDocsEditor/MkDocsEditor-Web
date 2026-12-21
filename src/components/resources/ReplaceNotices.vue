<script setup lang="ts">
import { mdiClose } from '@mdi/js'

import type { ResourceModel } from '@/api'
import ResourceThumb from '@/components/resources/ResourceThumb.vue'
import { linkedFromLabel, useLinkingPages } from '@/components/references/backlinks'
import { formatSize } from '@/services/icons'
import { formatWhen } from '@/services/time'
import { useTreeStore } from '@/stores/tree'
import { useUploadsStore } from '@/stores/uploads'
import type { StagedUpload } from '@/sync/uploadQueue'
import { deviceLabel } from '@/sync/uploads'

/**
 * How finished replaces ended when they could not simply replace (`docs/offline-resources.md` of
 * the backend, section 12): someone changed the file meanwhile, so both versions were kept, or it
 * had been deleted, so the new version brought it back. The choice already made loses nothing;
 * the notice can refine it, until it is closed.
 */
const uploads = useUploadsStore()
const tree = useTreeStore()
const { pagesOf, pageIdsOf } = useLinkingPages()

const nameOf = (path: string) => path.split('/').pop() ?? path

function mine(record: StagedUpload): string {
  return nameOf(record.finalPath ?? record.path)
}

function theirs(record: StagedUpload): string {
  return nameOf(record.keptBoth?.path ?? record.path)
}

function who(record: StagedUpload): string {
  const author = record.keptBoth?.changedBy
  return author?.displayName || author?.name || 'Someone'
}

function text(record: StagedUpload): string {
  if (record.notice === 'recreated')
    return `“${mine(record)}” had been deleted while you replaced it. Your version is back.`
  if (!record.keptBoth)
    return `Your new version was stored as “${mine(record)}”, next to the file that was there.`
  return `${who(record)} changed “${theirs(record)}” while you replaced it, so both versions are kept: yours is “${mine(record)}”.`
}

/** "The 3 pages", "The page", or "The pages" while unknown. */
function linkingPages(record: StagedUpload): string {
  const pages = record.keptBoth ? pagesOf(record.keptBoth.id) : null
  if (!pages) return 'The pages'
  return pages.length === 1 ? 'The page' : `The ${pages.length} pages`
}

/** The pages the notice shows linking to the own version, when known. */
function mineIds(record: StagedUpload): string[] | null {
  return (record.finalId && pageIdsOf(record.finalId)) || null
}

/** The file in the tree, for its picture. */
function resource(id: string | undefined): ResourceModel | undefined {
  const item = id ? tree.get(id) : undefined
  return item?.type === 'resource' ? item : undefined
}
</script>

<template>
  <v-card
    v-for="record in uploads.replaceNotices"
    :key="record.reservationId"
    class="mb-2"
    elevation="3"
    data-testid="replace-notice"
  >
    <v-card-text class="d-flex align-start ga-2 pb-0">
      <span class="flex-grow-1 text-body-medium" data-testid="replace-notice-text">
        {{ text(record) }}
      </span>
      <v-btn
        :icon="mdiClose"
        size="x-small"
        variant="text"
        aria-label="Close"
        data-testid="replace-notice-close"
        @click="uploads.keepBoth(record.reservationId)"
      />
    </v-card-text>
    <template v-if="record.notice === 'kept-both'">
      <div class="replace-notice__versions px-4 pt-2 text-body-small">
        <div data-testid="replace-notice-theirs">
          <ResourceThumb
            v-if="resource(record.keptBoth?.id)"
            :resource="resource(record.keptBoth?.id)!"
            :size="64"
          />
          <div class="font-weight-medium">{{ theirs(record) }}</div>
          <div v-if="record.keptBoth" class="text-medium-emphasis">
            {{ formatSize(record.keptBoth.size) }} · {{ who(record) }} ·
            {{ formatWhen(record.keptBoth.modtime) }}
          </div>
          <div
            v-if="record.keptBoth && pagesOf(record.keptBoth.id) !== undefined"
            class="text-medium-emphasis"
            data-testid="replace-notice-theirs-links"
          >
            {{ linkedFromLabel(pagesOf(record.keptBoth.id)) }}
          </div>
        </div>
        <div data-testid="replace-notice-mine">
          <ResourceThumb
            v-if="resource(record.finalId)"
            :resource="resource(record.finalId)!"
            :size="64"
          />
          <div class="font-weight-medium">{{ mine(record) }}</div>
          <div class="text-medium-emphasis">
            {{ formatSize(record.size) }} · you, {{ deviceLabel() }} ·
            {{ formatWhen(new Date(record.createdAt).toISOString()) }}
          </div>
          <div
            v-if="record.finalId && pagesOf(record.finalId) !== undefined"
            class="text-medium-emphasis"
            data-testid="replace-notice-mine-links"
          >
            {{ linkedFromLabel(pagesOf(record.finalId)) }}
          </div>
        </div>
      </div>
      <v-list density="compact" class="py-0">
        <v-list-item
          v-if="record.keptBoth"
          title="Use mine in the pages"
          :subtitle="`${linkingPages(record)} linking “${theirs(record)}” show your version; “${mine(record)}” goes.`"
          data-testid="replace-notice-use-mine"
          @click="uploads.useMine(record.reservationId, mineIds(record))"
        />
        <v-list-item
          title="Keep both"
          :subtitle="`Already done: the pages keep showing ${who(record) === 'Someone' ? 'the other' : `${who(record)}'s`} version, yours stays as “${mine(record)}”.`"
          data-testid="replace-notice-keep"
          @click="uploads.keepBoth(record.reservationId)"
        />
        <v-list-item
          title="Discard mine"
          :subtitle="`“${mine(record)}” is deleted.`"
          base-color="error"
          data-testid="replace-notice-discard"
          @click="uploads.deleteOwnVersion(record.reservationId, mineIds(record))"
        />
      </v-list>
    </template>
    <div
      v-if="
        record.notice !== 'kept-both' && record.finalId && pagesOf(record.finalId) !== undefined
      "
      class="px-4 pt-1 text-body-small text-medium-emphasis"
      data-testid="replace-notice-mine-links"
    >
      {{ linkedFromLabel(pagesOf(record.finalId)) }}
    </div>
    <v-card-actions v-if="record.notice !== 'kept-both'" class="flex-wrap">
      <v-btn
        size="small"
        color="error"
        data-testid="replace-notice-delete-again"
        @click="uploads.deleteOwnVersion(record.reservationId, mineIds(record))"
      >
        Delete it again
      </v-btn>
    </v-card-actions>
  </v-card>
</template>

<style scoped>
.replace-notice__versions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--app-space-4);
}
</style>
