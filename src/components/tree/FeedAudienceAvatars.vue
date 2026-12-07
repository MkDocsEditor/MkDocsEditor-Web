<script setup lang="ts">
import { mdiAccountGroup, mdiAccountMultiple, mdiAccountOffOutline } from '@mdi/js'
import { computed } from 'vue'

import UserAvatar from '@/components/common/UserAvatar.vue'
import type { Audience } from '@/stores/feedAudiences'
import { useFeedAudiencesStore } from '@/stores/feedAudiences'

/**
 * The accounts an audience shows the changes to, as a small avatar stack: up to `max`, then
 * `+N`. Readers get no account list, so they see a count. Everyone is a group, nobody an empty,
 * dashed, struck-through person.
 */
const props = withDefaults(defineProps<{ audience: Audience; size?: number; max?: number }>(), {
  size: 22,
  max: 3,
})

const audiences = useFeedAudiencesStore()
const people = computed(() => audiences.peopleOf(props.audience))
const shown = computed(() => people.value.slice(0, props.max))
const count = computed(() => (props.audience === 'everyone' ? 0 : props.audience.length))
const more = computed(() => count.value - shown.value.length)
</script>

<template>
  <span class="feed-audience-avatars" data-testid="feed-audience-avatars">
    <UserAvatar
      v-for="person in shown"
      :key="person.accountId"
      :name="person.displayName"
      :color="person.color"
      :account-id="person.accountId"
      :avatar="person.avatar"
      :size="size"
      class="feed-audience-avatars__avatar"
    />
    <!-- an own setting of everyone, e.g. below a folder with fewer: a group, as on Android -->
    <v-avatar
      v-if="audience === 'everyone'"
      :size="size"
      color="secondary-container"
      class="feed-audience-avatars__avatar"
      data-testid="feed-audience-everyone"
    >
      <v-icon :icon="mdiAccountGroup" :size="size * 0.65" />
    </v-avatar>
    <!-- nobody: an empty, dashed, struck-through person, as on Android -->
    <v-avatar
      v-else-if="count === 0"
      :size="size"
      class="feed-audience-avatars__nobody"
      data-testid="feed-audience-nobody"
    >
      <v-icon :icon="mdiAccountOffOutline" :size="size * 0.65" />
    </v-avatar>
    <v-avatar
      v-else-if="shown.length === 0"
      :size="size"
      color="surface-variant"
      class="feed-audience-avatars__avatar"
    >
      <v-icon :icon="mdiAccountMultiple" :size="size * 0.65" />
    </v-avatar>
    <v-avatar
      v-if="more > 0"
      :size="size"
      color="surface-variant"
      class="feed-audience-avatars__avatar"
    >
      +{{ more }}
    </v-avatar>
  </span>
</template>

<style scoped>
.feed-audience-avatars {
  display: inline-flex;
  align-items: center;
  flex: none;
}

.feed-audience-avatars__avatar {
  border: 2px solid rgb(var(--v-theme-surface));
  font-size: var(--md-sys-typescale-label-small-size);
  font-weight: 600;
}

.feed-audience-avatars__nobody {
  border: 1px dashed rgb(var(--v-theme-on-surface-variant));
  color: rgb(var(--v-theme-on-surface-variant));
  background: transparent;
}

.feed-audience-avatars__avatar + .feed-audience-avatars__avatar {
  margin-inline-start: calc(-1 * var(--app-space-2));
}
</style>
