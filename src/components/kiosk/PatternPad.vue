<script setup lang="ts">
import { computed, ref } from 'vue'

import { addDot, PATTERN_DOTS } from '@/services/kiosk'

/**
 * A 3×3 grid to draw a pattern on with a finger, a pen or the mouse. Emits the dots (0 to 8, row
 * by row) when the pointer is lifted.
 */
const props = defineProps<{
  disabled?: boolean
  /** Shows the last pattern in the error colour (a wrong one), until the next one starts. */
  error?: boolean
  label?: string
}>()
const emit = defineEmits<{ complete: [pattern: number[]] }>()

/** The grid in SVG units: dots at 50, 150 and 250. */
const SIZE = 300
const HIT_RADIUS = 42
const center = (dot: number) => ({ x: 50 + (dot % 3) * 100, y: 50 + Math.floor(dot / 3) * 100 })
const dots = Array.from({ length: PATTERN_DOTS }, (_, i) => ({ id: i, ...center(i) }))

const svg = ref<SVGSVGElement | null>(null)
const pattern = ref<number[]>([])
const pointer = ref<{ x: number; y: number } | null>(null)
const drawing = ref(false)
const showError = ref(false)

const line = computed(() => {
  const points = pattern.value.map((dot) => center(dot))
  if (drawing.value && pointer.value) points.push(pointer.value)
  return points.map((p) => `${p.x},${p.y}`).join(' ')
})

function toGrid(event: PointerEvent): { x: number; y: number } {
  const box = svg.value!.getBoundingClientRect()
  return {
    x: ((event.clientX - box.left) / box.width) * SIZE,
    y: ((event.clientY - box.top) / box.height) * SIZE,
  }
}

function hit(point: { x: number; y: number }): void {
  const dot = dots.find((d) => Math.hypot(d.x - point.x, d.y - point.y) <= HIT_RADIUS)
  if (dot) pattern.value = addDot(pattern.value, dot.id)
}

function down(event: PointerEvent): void {
  if (props.disabled) return
  event.preventDefault()
  svg.value?.setPointerCapture?.(event.pointerId)
  drawing.value = true
  showError.value = false
  pattern.value = []
  pointer.value = toGrid(event)
  hit(pointer.value)
}

function move(event: PointerEvent): void {
  if (!drawing.value) return
  pointer.value = toGrid(event)
  hit(pointer.value)
}

function up(): void {
  if (!drawing.value) return
  drawing.value = false
  pointer.value = null
  if (pattern.value.length > 0) emit('complete', [...pattern.value])
}

/** Clears the grid; with `wrong`, shows the pattern in red until the next one starts. */
function reset(wrong = false): void {
  showError.value = wrong
  if (!wrong) pattern.value = []
}

defineExpose({ reset })

const failed = computed(() => showError.value || (props.error === true && !drawing.value))
</script>

<template>
  <svg
    ref="svg"
    class="pattern-pad"
    :class="{ 'pattern-pad--error': failed, 'pattern-pad--disabled': disabled }"
    :viewBox="`0 0 ${SIZE} ${SIZE}`"
    role="img"
    :aria-label="label ?? 'Pattern'"
    data-testid="pattern-pad"
    @pointerdown="down"
    @pointermove="move"
    @pointerup="up"
    @pointercancel="up"
  >
    <polyline v-if="pattern.length" :points="line" class="pattern-pad__line" />
    <g v-for="dot in dots" :key="dot.id">
      <circle
        :cx="dot.x"
        :cy="dot.y"
        :r="pattern.includes(dot.id) ? 16 : 10"
        class="pattern-pad__dot"
        :class="{ 'pattern-pad__dot--on': pattern.includes(dot.id) }"
        :data-testid="`pattern-dot-${dot.id}`"
      />
    </g>
  </svg>
</template>

<style scoped>
.pattern-pad {
  width: min(320px, 80vw);
  aspect-ratio: 1;
  touch-action: none;
  user-select: none;
  cursor: pointer;
  --pattern-color: rgb(var(--v-theme-primary));
}
.pattern-pad--error {
  --pattern-color: rgb(var(--v-theme-error));
}
.pattern-pad--disabled {
  opacity: 0.5;
  cursor: default;
}
.pattern-pad__dot {
  fill: rgba(var(--v-theme-on-surface), 0.35);
  transition: r 0.1s;
}
.pattern-pad__dot--on {
  fill: var(--pattern-color);
}
.pattern-pad__line {
  fill: none;
  stroke: var(--pattern-color);
  stroke-width: 8;
  stroke-linecap: round;
  stroke-linejoin: round;
  opacity: 0.6;
}
</style>
