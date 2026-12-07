<script setup lang="ts">
import { mdiPulse } from '@mdi/js'
import { computed, nextTick, ref, watch } from 'vue'
import { useDisplay } from 'vuetify'
import { VBottomSheet, VMenu } from 'vuetify/components'

import type { AudienceItem } from '@/stores/feedAudiences'
import { useFeedAudiencesStore } from '@/stores/feedAudiences'

import FeedAudienceAvatars from './FeedAudienceAvatars.vue'
import FeedAudienceEditor from './FeedAudienceEditor.vue'

/**
 * The accounts What's going on shows the changes of a folder or page to, as a small avatar stack;
 * nothing when it shows them to everyone without a setting of its own. A tap opens whom, and for editors and admins the choice:
 * a popover, a bottom sheet on a phone. `labelled` adds the words and names (a folder's header).
 */
const props = defineProps<{
  item: AudienceItem
  labelled?: boolean
  /** Only for a setting of its own, not an inherited one (a card in its folder). */
  own?: boolean
  size?: number
}>()

const audiences = useFeedAudiencesStore()
audiences.ensureLoaded()
const { smAndDown: phone } = useDisplay()
const open = ref(false)

const marked = computed(() =>
  props.own
    ? audiences.available === true && audiences.ownSetting(props.item.id) !== undefined
    : audiences.isMarked(props.item),
)
const audience = computed(() => audiences.resolve(props.item).audience)
// while open after a tap on Everyone or Inherit, it has no mark of its own: still say whom
const hint = computed(() => audiences.hint(props.item) ?? 'Activity shown to everyone')

/**
 * Closed without a mark, the button goes away: its focus goes to what holds it, a card, instead
 * of the page.
 */
const root = ref<HTMLElement | null>(null)
watch(open, (isOpen) => {
  if (isOpen || marked.value) return
  const holder = root.value?.parentElement?.closest<HTMLElement>('a[href], button, [tabindex]')
  if (holder) void nextTick(() => holder.focus())
})
</script>

<template>
  <!-- a card is a link: a tap here opens the audience, not the card -->
  <!-- stays while open: a tap on Everyone or Inherit may take the mark away -->
  <span v-if="marked || open" ref="root" class="feed-audience-indicator" @click.stop.prevent>
    <component
      :is="phone ? VBottomSheet : VMenu"
      v-model="open"
      v-bind="
        phone
          ? {}
          : { location: labelled ? 'bottom start' : 'bottom end', closeOnContentClick: false }
      "
    >
      <template #activator="{ props: activator }">
        <button
          v-bind="activator"
          type="button"
          class="feed-audience-indicator__button"
          :class="{ 'feed-audience-indicator__button--labelled': labelled }"
          :title="hint"
          :aria-label="hint"
          data-testid="feed-audience-indicator"
        >
          <!-- a phone's page bar is narrow: the pill alone tells it from who is online -->
          <v-icon
            v-if="!labelled && !phone"
            :icon="mdiPulse"
            size="16"
            class="text-medium-emphasis"
          />
          <span v-if="labelled" class="text-body-small text-medium-emphasis"
            >Activity shown to</span
          >
          <FeedAudienceAvatars :audience="audience" :size="size ?? 22" />
          <span v-if="labelled" class="text-body-medium text-truncate">
            {{ audiences.describe(audience) }}
          </span>
        </button>
      </template>
      <v-card :max-width="phone ? undefined : 360" data-testid="feed-audience-hint">
        <FeedAudienceEditor :item="item" />
      </v-card>
    </component>
  </span>
</template>

<style scoped>
.feed-audience-indicator {
  display: inline-flex;
  flex: none;
  max-width: 100%;
}

/* the words may shorten in a narrow header; the avatars alone never shrink */
.feed-audience-indicator:has(.feed-audience-indicator__button--labelled) {
  flex: 0 1 auto;
  min-width: 0;
}

.feed-audience-indicator__button {
  display: inline-flex;
  align-items: center;
  gap: var(--app-space-1);
  min-width: 0;
  max-width: 100%;
  padding: var(--app-space-half) var(--app-space-2);
  border: none;
  border-radius: var(--md-sys-shape-corner-full);
  color: inherit;
  font: inherit;
  background: rgba(var(--v-theme-on-surface), 0.06);
  cursor: pointer;
}

.feed-audience-indicator__button:hover {
  background: rgba(var(--v-theme-on-surface), 0.1);
}

.feed-audience-indicator__button:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: 2px;
}

.feed-audience-indicator__button--labelled {
  gap: var(--app-space-2);
  padding-inline: var(--app-space-2) var(--app-space-4);
}
</style>
