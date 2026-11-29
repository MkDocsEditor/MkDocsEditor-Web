<script setup lang="ts">
import { mdiChevronDown, mdiChevronUp } from '@mdi/js'
import { computed, ref } from 'vue'

import type { FeedEntry } from '@/api'
import LoadError from '@/components/common/LoadError.vue'
import UserAvatar from '@/components/common/UserAvatar.vue'
import { formatDate, formatWhen } from '@/services/time'
import { usePageMetaStore } from '@/stores/pageMeta'
import { useTreeStore } from '@/stores/tree'

import FeedEntryItem from './FeedEntryItem.vue'
import { groupAuthors, groupFeed, groupHeadings, isExpanded } from './feedGroups'
import type { FeedGroup } from './feedGroups'
import { detailsOf, nameOf, peopleText } from './feedText'
import type { Feed } from './useFeed'

/**
 * The changes of a feed (`useFeed`), the edits of a page folded into one row, with the older
 * ones a click away. An entry leads to its page or folder while that is still there.
 */
const props = defineProps<{
  feed: Feed
  /** Shown when the feed has no entries. */
  empty: string
}>()

const tree = useTreeStore()
const pageMeta = usePageMetaStore()

/** The edits of a page folded into one row (`groupFeed`), over what is loaded. */
const groups = computed(() => groupFeed(props.feed.entries.value))
/** The entries of the groups shown open: a group stays open when edits join it. */
const expanded = ref<ReadonlySet<string>>(new Set())

function toggle(group: FeedGroup): void {
  const next = new Set(expanded.value)
  if (isExpanded(group, next)) for (const e of group.entries) next.delete(e.id)
  else next.add(group.entries[0]!.id)
  expanded.value = next
}

/** The page of an entry by its title while it exists, else by the name in its path. */
function entryName(entry: FeedEntry): string {
  const page = entry.documentId ? tree.get(entry.documentId) : undefined
  return page ? pageMeta.title(page) : (entry.title ?? nameOf(entry.path))
}

/**
 * Where an edit opens its page: at the lines it changed (servers with `feed-ranges`), else at
 * the first section it touched that is still there. No changed lines: at the top.
 */
function changeQueryOf(entry: FeedEntry): Record<string, string | string[]> {
  const summary = entry.kind === 'edited' ? entry.summary : undefined
  if (!summary) return {}
  if (summary.ranges)
    return summary.ranges.length > 0
      ? { change: JSON.stringify({ hash: summary.textHash, ranges: summary.ranges }) }
      : {}
  return summary.headings.length > 0 ? { section: summary.headings } : {}
}

/** Where an entry leads: the page, or the folder found by its path, while it still exists. */
function entryLink(entry: FeedEntry) {
  if (entry.kind === 'deleted') return undefined
  if (entry.itemType === 'document') {
    // the server gives the id only while the page is there
    if (!entry.documentId) return undefined
    return { name: 'document', params: { id: entry.documentId }, query: changeQueryOf(entry) }
  }
  const section = tree.byPath(entry.path)
  return section?.type === 'section' ? { name: 'section', params: { id: section.id } } : undefined
}
</script>

<template>
  <LoadError
    v-if="feed.error.value && feed.entries.value.length === 0"
    title="Could not load the changes"
    :error="feed.error.value"
    @retry="feed.refresh()"
  />
  <v-list
    v-else-if="feed.entries.value.length > 0"
    lines="two"
    class="app-card-list py-0"
    data-testid="feed"
  >
    <template v-for="group in groups" :key="group.entries[0]!.id">
      <FeedEntryItem
        v-if="group.entries.length === 1"
        :entry="group.entries[0]!"
        :name="entryName(group.entries[0]!)"
        :to="entryLink(group.entries[0]!)"
      />
      <template v-else>
        <!-- the edits of one page: opens where the newest one is -->
        <v-list-item :to="entryLink(group.entries[0]!)" data-testid="feed-group">
          <template #prepend>
            <v-avatar-group class="me-4">
              <UserAvatar
                v-for="author in groupAuthors(group).slice(0, 3)"
                :key="author.accountId ?? author.displayName"
                :name="author.displayName"
                :color="author.color"
                :account-id="author.accountId"
                :avatar="author.avatar"
                size="32"
                class="text-body-small"
              />
            </v-avatar-group>
          </template>
          <v-list-item-title class="text-wrap">
            {{ peopleText(groupAuthors(group)) }} edited
            <strong>{{ entryName(group.entries[0]!) }}</strong>
          </v-list-item-title>
          <v-list-item-subtitle class="text-wrap">
            {{ detailsOf(group.entries[0]!) }} ·
            <span data-testid="feed-group-count">{{ group.entries.length }} edits</span>
            <span
              v-if="groupHeadings(group).length > 0"
              class="d-block"
              data-testid="feed-headings"
            >
              In {{ groupHeadings(group).join(', ') }}
            </span>
          </v-list-item-subtitle>
          <template #append>
            <span
              class="text-body-small text-medium-emphasis ms-2"
              :title="formatDate(group.entries[0]!.time)"
            >
              {{ formatWhen(group.entries[0]!.time) }}
            </span>
            <v-btn
              :icon="isExpanded(group, expanded) ? mdiChevronUp : mdiChevronDown"
              :aria-label="
                isExpanded(group, expanded)
                  ? 'Hide the single edits'
                  : `Show the ${group.entries.length} edits`
              "
              :aria-expanded="isExpanded(group, expanded)"
              variant="text"
              size="small"
              class="ms-1"
              data-testid="feed-group-toggle"
              @click.prevent.stop="toggle(group)"
            />
          </template>
        </v-list-item>
        <template v-if="isExpanded(group, expanded)">
          <FeedEntryItem
            v-for="entry in group.entries"
            :key="entry.id"
            :entry="entry"
            :name="entryName(entry)"
            :to="entryLink(entry)"
            nested
          />
        </template>
      </template>
    </template>
  </v-list>
  <p
    v-else-if="feed.available.value && !feed.loading.value"
    class="text-body-medium text-medium-emphasis"
    data-testid="feed-empty"
  >
    {{ empty }}
  </p>
  <v-progress-linear v-if="feed.loading.value" indeterminate class="mt-2" />
  <div v-if="feed.next.value" class="d-flex justify-center mt-2">
    <v-btn :disabled="feed.loading.value" data-testid="feed-more" @click="feed.loadMore()">
      Show older changes
    </v-btn>
  </div>
</template>
