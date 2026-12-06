<script setup lang="ts">
import { mdiEyeOffOutline } from '@mdi/js'
import { computed } from 'vue'

import type { SectionModel } from '@/api'
import { useFeedAudiencesStore } from '@/stores/feedAudiences'

/**
 * Says that What's going on shows the changes of `section` to some accounts only; nothing when it
 * shows them to everyone. As a chip with the hint (the header of a folder), or quietly as an icon
 * that opens the hint (the bar of a page). Editors and admins open the dialog from it.
 */
const props = defineProps<{ section: SectionModel; quiet?: boolean }>()

const audiences = useFeedAudiencesStore()
audiences.ensureLoaded()
const hint = computed(() => audiences.hint(props.section))
</script>

<template>
  <template v-if="hint">
    <v-menu v-if="quiet" location="bottom end">
      <template #activator="{ props: menu }">
        <v-btn
          v-bind="menu"
          :icon="mdiEyeOffOutline"
          size="small"
          variant="text"
          :aria-label="hint"
          :title="hint"
          data-testid="feed-audience-indicator"
        />
      </template>
      <v-card max-width="320" data-testid="feed-audience-hint">
        <v-card-text> {{ hint }}. The page stays visible and searchable for everyone. </v-card-text>
        <v-card-actions v-if="audiences.canChange">
          <v-spacer />
          <v-btn data-testid="feed-audience-change" @click="audiences.open(section)">
            Change…
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-menu>
    <v-chip
      v-else
      :prepend-icon="mdiEyeOffOutline"
      size="small"
      variant="tonal"
      :link="audiences.canChange"
      :title="audiences.canChange ? 'Who sees changes in What’s going on…' : undefined"
      class="feed-audience-indicator"
      data-testid="feed-audience-indicator"
      @click="audiences.canChange && audiences.open(section)"
    >
      <span class="text-truncate">{{ hint }}</span>
    </v-chip>
  </template>
</template>

<style scoped>
.feed-audience-indicator {
  max-width: 100%;
}
</style>
