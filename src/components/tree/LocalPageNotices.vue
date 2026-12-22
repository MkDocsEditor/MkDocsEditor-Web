<script setup lang="ts">
import { mdiClose } from '@mdi/js'
import { ref } from 'vue'

import { localLabel } from '@/services/localItems'
import { localTreeItem } from '@/services/treeIndex'
import { useItemActionsStore } from '@/stores/itemActions'
import { nameOf as currentName, treeItemOf, useLocalPagesStore } from '@/stores/localPages'
import { useTreeStore } from '@/stores/tree'
import type { StagedPage } from '@/sync/pageQueue'

import ComparePagesDialog from './ComparePagesDialog.vue'

/**
 * Pages and folders of this browser the server refused (`docs/offline-resources.md` of the
 * backend, sections 7 and 13), one notice each until the user acts or closes it. The page stays
 * in this browser either way, with its text, listed as failed in its folder. Also the pages the
 * server gave another name, since theirs was taken (section 12): both are kept, and the notice
 * offers to compare them.
 */
const localPages = useLocalPagesStore()
const tree = useTreeStore()
const actions = useItemActionsStore()

/** The name a page or folder was created with. */
const nameOf = (record: StagedPage) =>
  (record.path.split('/').pop() ?? record.path).replace(/\.md$/i, '')

const STUCK: Record<NonNullable<StagedPage['stuck']>, string> = {
  'too-large': 'the changes are too large for the server',
  'read-only': 'you can only read this page now',
  refused: 'the server refused the connection for this page',
}

function text(record: StagedPage): string {
  const what = record.type === 'section' ? 'folder' : 'page'
  if (record.reason === 'page-deleted')
    return `The ${what} “${nameOf(record)}” was deleted on the server since it was created here. Your text is still in this browser.`
  const why = localLabel({ ...record, state: 'rejected' }).replace(/^Failed: /, '')
  return `The ${what} “${nameOf(record)}” could not be created on the server: ${why}.`
}

/** Refused for good: trying again would get the same answer. */
function canRetry(record: StagedPage): boolean {
  return !['lost', 'foreign-actor'].includes(record.reason ?? '')
}

const finalName = (record: StagedPage) => nameOf({ ...record, path: record.finalPath ?? '' })

/** The path of the page that has the name this one asked for, next to where this one is now. */
const otherPath = (record: StagedPage) =>
  [...(record.finalPath ?? '').split('/').slice(0, -1), record.path.split('/').pop()].join('/')

function keptBothText(record: StagedPage): string {
  if (/^(index|readme)$/i.test(nameOf(record)))
    return `The folder already has an index page, so yours is the page “${finalName(record)}” now.`
  return `Another page “${nameOf(record)}” was created there meanwhile, so both are kept: yours is “${finalName(record)}”.`
}

const compareOpen = ref(false)
const compared = ref<{ mine: string; theirs: string } | null>(null)

function compare(record: StagedPage): void {
  const theirs = tree.byPath(otherPath(record))
  compared.value = { mine: record.finalId ?? record.reservationId, theirs: theirs?.id ?? '' }
  compareOpen.value = true
}

/**
 * "Discard…" through the delete confirmation, which discards a page of this browser. By the record:
 * the tree may not show the item, or have one of the server under its id.
 */
function discard(record: StagedPage): void {
  const item = tree.get(record.reservationId)
  const shown = item && item.type !== 'resource' && item.local
  actions.remove(shown ? item : localTreeItem(treeItemOf(record)))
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
        v-if="localPages.canRename(record)"
        size="small"
        data-testid="local-page-notice-rename"
        @click="actions.renameLocal(record)"
      >
        Rename…
      </v-btn>
      <v-btn
        v-if="record.type === 'document'"
        size="small"
        :to="{ name: 'document', params: { id: record.reservationId } }"
      >
        Open
      </v-btn>
      <v-btn
        v-if="record.type === 'document' && !['lost', 'unreadable'].includes(record.reason ?? '')"
        size="small"
        data-testid="local-page-notice-save"
        @click="localPages.saveAsFile(record)"
      >
        Save as file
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
  <v-card
    v-for="record in localPages.stuck"
    :key="record.reservationId"
    class="mb-2"
    elevation="3"
    data-testid="stuck-page-notice"
  >
    <v-card-text class="d-flex align-start ga-2 pb-0">
      <span class="flex-grow-1 text-body-medium">
        The latest text of “{{ currentName(record) }}” is not on the server:
        {{ STUCK[record.stuck!] }}. It is still in this browser.
      </span>
      <v-btn
        :icon="mdiClose"
        size="x-small"
        variant="text"
        aria-label="Close"
        @click="localPages.closeStuck(record.reservationId)"
      />
    </v-card-text>
    <v-card-actions class="flex-wrap">
      <v-btn
        size="small"
        data-testid="stuck-page-notice-retry"
        @click="localPages.sendStuck(record.reservationId)"
      >
        Try again
      </v-btn>
      <v-btn size="small" :to="{ name: 'document', params: { id: record.reservationId } }">
        Open
      </v-btn>
      <v-btn
        size="small"
        data-testid="stuck-page-notice-save"
        @click="localPages.saveAsFile(record)"
      >
        Save as file
      </v-btn>
    </v-card-actions>
  </v-card>
  <v-card
    v-for="record in localPages.keptBoth"
    :key="record.reservationId"
    class="mb-2"
    elevation="3"
    data-testid="kept-both-notice"
  >
    <v-card-text class="d-flex align-start ga-2 pb-0">
      <span class="flex-grow-1 text-body-medium" data-testid="kept-both-notice-text">
        {{ keptBothText(record) }}
      </span>
      <v-btn
        :icon="mdiClose"
        size="x-small"
        variant="text"
        aria-label="Close"
        @click="localPages.dismiss(record.reservationId)"
      />
    </v-card-text>
    <v-card-actions class="flex-wrap">
      <v-btn
        size="small"
        data-testid="kept-both-notice-keep"
        @click="localPages.dismiss(record.reservationId)"
      >
        Keep both
      </v-btn>
      <v-btn
        v-if="tree.byPath(otherPath(record))"
        size="small"
        data-testid="kept-both-notice-compare"
        @click="compare(record)"
      >
        Compare
      </v-btn>
    </v-card-actions>
  </v-card>
  <ComparePagesDialog
    v-if="compared"
    v-model="compareOpen"
    :mine="compared.mine"
    :theirs="compared.theirs"
  />
</template>
