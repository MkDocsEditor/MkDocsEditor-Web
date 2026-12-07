<script setup lang="ts">
import { computed } from 'vue'
import { useDisplay } from 'vuetify'

import AppDialog from '@/components/common/AppDialog.vue'
import { useFeedAudiencesStore } from '@/stores/feedAudiences'

import FeedAudienceEditor from './FeedAudienceEditor.vue'

/**
 * Whom What's going on shows the changes of a folder or page to, opened from its menu: the same
 * choice as at its avatars, as a small dialog, a bottom sheet on a phone. Lives in the app shell.
 */
const audiences = useFeedAudiencesStore()
const { smAndDown: phone } = useDisplay()

const open = computed({
  get: () => audiences.editing !== null,
  set: (value) => {
    if (!value) audiences.editing = null
  },
})
</script>

<template>
  <v-bottom-sheet v-if="phone" v-model="open">
    <v-card v-if="audiences.editing" data-testid="feed-audience-sheet">
      <FeedAudienceEditor :item="audiences.editing" />
    </v-card>
  </v-bottom-sheet>
  <AppDialog v-else v-model="open">
    <v-card v-if="audiences.editing" data-testid="feed-audience-sheet">
      <FeedAudienceEditor :item="audiences.editing" />
      <v-card-actions class="pt-0">
        <v-spacer />
        <v-btn data-testid="feed-audience-done" @click="open = false">Done</v-btn>
      </v-card-actions>
    </v-card>
  </AppDialog>
</template>
