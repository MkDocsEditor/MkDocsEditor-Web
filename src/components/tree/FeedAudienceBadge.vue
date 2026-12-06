<script setup lang="ts">
import { mdiEyeOffOutline } from '@mdi/js'

/**
 * The icon of a folder, with an eye-off badge when What's going on shows its changes to some
 * accounts only. The hint is its tooltip; where there is no hover, the place shows it as text too.
 */
defineProps<{ icon: string; color?: string; size?: string | number; hint?: string }>()
</script>

<template>
  <span v-if="hint" :title="hint" class="d-inline-flex" data-testid="feed-audience-badge">
    <v-badge
      :icon="mdiEyeOffOutline"
      color="surface-variant"
      location="bottom end"
      offset-x="2"
      offset-y="2"
    >
      <v-icon :icon="icon" :color="color" :size="size" />
    </v-badge>
  </span>
  <v-icon v-else :icon="icon" :color="color" :size="size" />
</template>
