<script setup lang="ts">
import { computed } from 'vue'

import type { AudienceItem } from '@/stores/feedAudiences'
import { useFeedAudiencesStore } from '@/stores/feedAudiences'

import FeedAudienceAvatars from './FeedAudienceAvatars.vue'

/**
 * The people of a folder's or page's own audience, small, at the end of its row in the tree; a
 * group for its own Everyone. Only where it is set: what inherits it stays plain, and so does a
 * collapsed folder with a setting deeper inside.
 */
const props = defineProps<{ item: AudienceItem }>()

const audiences = useFeedAudiencesStore()
const audience = computed(() =>
  audiences.available ? audiences.ownSetting(props.item.id) : undefined,
)
</script>

<template>
  <span
    v-if="audience !== undefined"
    :title="audiences.hint(item)"
    :aria-label="audiences.hint(item)"
    role="img"
    class="d-inline-flex ms-1"
    data-testid="feed-audience-mark"
  >
    <FeedAudienceAvatars :audience="audience" :size="18" :max="2" />
  </span>
</template>
