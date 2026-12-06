<script setup lang="ts">
import { mdiArrowLeft } from '@mdi/js'
import { onMounted, ref } from 'vue'

import PageHeader from '@/components/common/PageHeader.vue'
import { useFeedAudiencesStore } from '@/stores/feedAudiences'

import FeedList from './dashboard/FeedList.vue'
import { useFeed } from './dashboard/useFeed'

/**
 * All activity: every change the server recorded, of pages and folders, also of those that are
 * gone (shown, but they lead nowhere). The dashboard shows the part that leads back into pages.
 */
// folders can show their changes to some accounts only (`feed-audience`); here they can be shown
const audiences = useFeedAudiencesStore()
const showHidden = ref(false)
const feed = useFeed({ filter: () => (showHidden.value ? { includeHidden: true } : {}) })
onMounted(() => {
  audiences.ensureLoaded()
  void feed.refresh()
})
</script>

<template>
  <v-container class="pb-16">
    <PageHeader title="All activity" testid="activity-title">
      <template #actions>
        <v-btn :prepend-icon="mdiArrowLeft" :to="{ name: 'home' }" data-testid="activity-back">
          What’s going on
        </v-btn>
      </template>
    </PageHeader>
    <v-switch
      v-if="audiences.available && feed.available.value !== false"
      v-model="showHidden"
      label="Show hidden folders"
      color="primary"
      density="compact"
      hide-details
      inset
      data-testid="activity-show-hidden"
    />
    <v-alert v-if="feed.available.value === false" type="info" variant="tonal">
      This server records no changes.
    </v-alert>
    <FeedList v-else :feed="feed" empty="No changes yet." />
  </v-container>
</template>
