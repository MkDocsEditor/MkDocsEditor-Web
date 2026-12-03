<script setup lang="ts">
import { mdiHome } from '@mdi/js'
import { computed } from 'vue'

import type { SectionModel } from '@/api'

/** The path to an item: its folders, then the item itself (the open page, folder or file). */
const props = defineProps<{ ancestors: SectionModel[]; current: string }>()

const items = computed(() => [
  ...props.ancestors.map((section, i) => ({
    title: i === 0 ? 'Wiki' : section.name,
    to: i === 0 ? { name: 'files' } : { name: 'section', params: { id: section.id } },
    disabled: false,
  })),
  { title: props.current, disabled: true },
])
</script>

<template>
  <v-breadcrumbs :items="items" class="px-0 flex-wrap">
    <template #prepend>
      <v-icon :icon="mdiHome" size="small" class="me-1" />
    </template>
  </v-breadcrumbs>
</template>

<style scoped>
/* The open item ends the path: not a link, but as readable as the folders before it. */
:deep(.v-breadcrumbs-item--disabled) {
  opacity: 1;
  font-weight: 500;
}
</style>
