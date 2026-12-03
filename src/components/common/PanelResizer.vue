<script setup lang="ts">
import { computed, ref } from 'vue'

/**
 * A handle on the right edge of a side panel that changes its width: drag it, or focus it and
 * use the arrow keys (Home and End for the smallest and largest width). A double click goes back
 * to the default width.
 */
const props = defineProps<{ min: number; max: number; default: number; label: string }>()
const width = defineModel<number>({ required: true })

const dragging = ref(false)
let startX = 0
let startWidth = 0

const clamp = (value: number) => Math.round(Math.min(props.max, Math.max(props.min, value)))
const now = computed(() => clamp(width.value))

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return
  event.preventDefault()
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  dragging.value = true
  startX = event.clientX
  startWidth = now.value
}

function onPointerMove(event: PointerEvent): void {
  if (!dragging.value) return
  width.value = clamp(startWidth + event.clientX - startX)
}

function onPointerUp(event: PointerEvent): void {
  if (!dragging.value) return
  dragging.value = false
  ;(event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId)
}

const STEP = 16
function onKeyDown(event: KeyboardEvent): void {
  const next: Record<string, number> = {
    ArrowLeft: now.value - STEP,
    ArrowRight: now.value + STEP,
    Home: props.min,
    End: props.max,
  }
  if (!(event.key in next)) return
  event.preventDefault()
  width.value = clamp(next[event.key]!)
}
</script>

<template>
  <div
    class="panel-resizer"
    :class="{ 'panel-resizer--dragging': dragging }"
    role="separator"
    aria-orientation="vertical"
    :aria-label="label"
    :aria-valuemin="min"
    :aria-valuemax="max"
    :aria-valuenow="now"
    tabindex="0"
    title="Drag to resize, double-click for the default width"
    data-testid="panel-resizer"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @dblclick="width = props.default"
    @keydown="onKeyDown"
  />
</template>

<style scoped>
/* A thin strip over the panel's edge; it shows when pointed at, dragged or focused. */
.panel-resizer {
  position: absolute;
  top: 0;
  inset-inline-end: calc(var(--app-space-1) * -1);
  width: var(--app-space-2);
  height: 100%;
  cursor: col-resize;
  z-index: 1;
  touch-action: none;
}
.panel-resizer::after {
  content: '';
  position: absolute;
  inset-block: 0;
  inset-inline-start: calc(var(--app-space-1) - 1px);
  width: 2px;
  background: rgb(var(--v-theme-primary));
  opacity: 0;
  transition: opacity var(--md-sys-motion-duration-short2);
}
.panel-resizer:hover::after,
.panel-resizer:focus-visible::after,
.panel-resizer--dragging::after {
  opacity: 1;
}
.panel-resizer:focus-visible {
  outline: none;
}
</style>
