<script setup lang="ts">
import { computed } from 'vue'

import { DASHBOARD_KINDS, cleanChoice } from '@/services/feedFilter'
import type { DashboardFeedChoice, DashboardKind, FeedWho } from '@/services/feedFilter'

/**
 * The filter of the changes on the dashboard: by whom, and which kinds. Changes on disk and by
 * the server are part of everybody's; with "Me" or "Others" the External chip adds them.
 */
const model = defineModel<Partial<DashboardFeedChoice>>({ required: true })
const choice = computed(() => cleanChoice(model.value))

const WHO: { value: FeedWho; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'me', label: 'Me' },
  { value: 'others', label: 'Others' },
]

function setWho(who: FeedWho): void {
  model.value = { ...choice.value, who }
}

function toggleExternal(): void {
  model.value = { ...choice.value, external: !choice.value.external }
}

function toggleKind(kind: DashboardKind): void {
  const kinds = choice.value.kinds
  // the last kind stays on: no kind would be the whole feed
  if (kinds.includes(kind) && kinds.length === 1) return
  model.value = {
    ...choice.value,
    kinds: kinds.includes(kind) ? kinds.filter((k) => k !== kind) : [...kinds, kind],
  }
}
</script>

<template>
  <div class="feed-filter-chips" data-testid="feed-filters">
    <div class="feed-filter-chips__group" role="radiogroup" aria-label="Changes by">
      <v-chip
        v-for="who in WHO"
        :key="who.value"
        :variant="choice.who === who.value ? 'flat' : 'outlined'"
        :color="choice.who === who.value ? 'primary' : undefined"
        size="small"
        role="radio"
        :aria-checked="choice.who === who.value"
        :data-testid="`feed-who-${who.value}`"
        @click="setWho(who.value)"
      >
        {{ who.label }}
      </v-chip>
      <v-chip
        :variant="choice.external && choice.who !== 'all' ? 'flat' : 'outlined'"
        :color="choice.external && choice.who !== 'all' ? 'primary' : undefined"
        :disabled="choice.who === 'all'"
        size="small"
        role="checkbox"
        :aria-checked="choice.who === 'all' || choice.external"
        title="Changes on disk and by the server"
        data-testid="feed-external"
        @click="toggleExternal"
      >
        External
      </v-chip>
    </div>
    <div class="feed-filter-chips__group" role="group" aria-label="Kinds of changes">
      <v-chip
        v-for="kind in DASHBOARD_KINDS"
        :key="kind.kind"
        :variant="choice.kinds.includes(kind.kind) ? 'flat' : 'outlined'"
        :color="choice.kinds.includes(kind.kind) ? 'primary' : undefined"
        :disabled="choice.kinds.length === 1 && choice.kinds.includes(kind.kind)"
        size="small"
        role="checkbox"
        :aria-checked="choice.kinds.includes(kind.kind)"
        :data-testid="`feed-kind-${kind.kind}`"
        @click="toggleKind(kind.kind)"
      >
        {{ kind.label }}
      </v-chip>
    </div>
  </div>
</template>

<style scoped>
.feed-filter-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--app-space-2) var(--app-space-4);
}
.feed-filter-chips__group {
  display: flex;
  flex-wrap: wrap;
  gap: var(--app-space-2);
}
</style>
