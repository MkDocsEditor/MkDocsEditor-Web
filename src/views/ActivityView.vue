<script setup lang="ts">
import { mdiArrowLeft } from '@mdi/js'
import { onMounted } from 'vue'

import PageHeader from '@/components/common/PageHeader.vue'

import FeedList from './dashboard/FeedList.vue'
import { useFeed } from './dashboard/useFeed'

/**
 * All activity: every change the server recorded, of pages and folders, also of those that are
 * gone (shown, but they lead nowhere). The dashboard shows the part that leads back into pages.
 */
const feed = useFeed()
onMounted(() => void feed.refresh())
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
    <v-alert v-if="feed.available.value === false" type="info" variant="tonal">
      This server records no changes.
    </v-alert>
    <FeedList v-else :feed="feed" empty="No changes yet." />
  </v-container>
</template>
