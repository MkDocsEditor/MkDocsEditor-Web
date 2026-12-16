<script setup lang="ts">
import {
  authorHighlight,
  fadeIn,
  formatTables,
  lineNumbers,
  syncScroll,
} from '@/composables/preferences'
import type { AuthorHighlightMode } from '@/editor/authorship'

const authorModes: { value: AuthorHighlightMode; title: string }[] = [
  { value: 'marker', title: 'Strip and marker' },
  { value: 'strip', title: 'Strip next to the line' },
  { value: 'off', title: 'Off' },
]
</script>

<template>
  <v-card title="Documents" data-testid="settings-editor">
    <v-card-text class="d-flex flex-column ga-4">
      <v-switch
        v-model="lineNumbers"
        color="primary"
        label="Show line numbers"
        messages="On wide screens; phones have no room for them."
        data-testid="setting-line-numbers"
      />
      <v-switch
        v-model="syncScroll"
        color="primary"
        label="Sync scrolling in split view"
        messages="Scrolling the text or the preview scrolls the other one along."
        data-testid="setting-sync-scroll"
      />
      <v-switch
        v-model="formatTables"
        color="primary"
        label="Line up tables"
        messages="When the cursor leaves a table, its cells get spaces so that the pipes line up."
        data-testid="setting-format-tables"
      />
      <v-switch
        v-model="fadeIn"
        color="primary"
        label="Animate edits of others"
        messages="Text that others and AI agents write fades in as it appears. Not when your system reduces motion."
        data-testid="setting-fade-in"
      />
      <v-select
        v-model="authorHighlight"
        :items="authorModes"
        label="Show who wrote what"
        hint="Text by others gets a strip in their color, and a marker where it was changed."
        persistent-hint
        data-testid="setting-author-highlight"
      />
    </v-card-text>
  </v-card>
</template>
