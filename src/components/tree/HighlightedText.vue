<script setup lang="ts">
import { computed } from 'vue'

import type { SyntaxSpan } from '@/composables/syntaxHighlights'
import type { MatchRange } from '@/services/search'

/**
 * Text with its matches marked; with `syntax` also in the colours of the editor, the marks on
 * top of them.
 */
const props = defineProps<{ text: string; matches: MatchRange[]; syntax?: SyntaxSpan[] | null }>()

const parts = computed(() => {
  const cuts = new Set([0, props.text.length])
  for (const [from, to] of props.matches) cuts.add(from).add(to)
  for (const { from, to } of props.syntax ?? []) cuts.add(from).add(to)
  const points = [...cuts].sort((a, b) => a - b)
  const result: { text: string; match: boolean; classes: string }[] = []
  let match = 0
  let span = 0
  const syntax = props.syntax ?? []
  for (let i = 0; i < points.length - 1; i++) {
    const from = points[i]!
    const to = points[i + 1]!
    if (from >= to) continue
    while (match < props.matches.length && props.matches[match]![1] <= from) match++
    while (span < syntax.length && syntax[span]!.to <= from) span++
    const isMatch = match < props.matches.length && props.matches[match]![0] <= from
    const classes = span < syntax.length && syntax[span]!.from <= from ? syntax[span]!.classes : ''
    const last = result.at(-1)
    if (last && last.match === isMatch && last.classes === classes)
      last.text += props.text.slice(from, to)
    else result.push({ text: props.text.slice(from, to), match: isMatch, classes })
  }
  return result
})
</script>

<template>
  <span
    ><template v-for="(part, i) in parts" :key="i"
      ><mark v-if="part.match" class="highlighted-text" :class="part.classes || undefined">{{
        part.text
      }}</mark
      ><span v-else-if="part.classes" :class="part.classes">{{ part.text }}</span
      ><template v-else>{{ part.text }}</template></template
    ></span
  >
</template>

<style scoped>
.highlighted-text {
  background: rgb(var(--v-theme-primary-container));
  color: rgb(var(--v-theme-on-primary-container)) !important;
  font-weight: 600;
  border-radius: var(--md-sys-shape-corner-extra-small);
}
</style>
