import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import { useDisplay } from 'vuetify'

/**
 * The width of the navigation tree with a mouse: as wide as its rows need at the folders open
 * now, at least `min` and at most `maxShare` of the window; wider rows scroll sideways inside
 * the tree. The drawer animates its width, so the tree grows and shrinks smoothly as folders
 * open and close. With a finger (phones) the tree keeps a fixed width and large rows.
 */
export const TREE_WIDTH = { min: 220, default: 300, maxShare: 0.4 }

/** Whether the main pointer is precise (a mouse or a touchpad). */
export function usePointerFine(): Ref<boolean> {
  const query = globalThis.matchMedia?.('(pointer: fine)')
  const fine = ref(query?.matches ?? true)
  const update = (event: MediaQueryListEvent) => (fine.value = event.matches)
  query?.addEventListener?.('change', update)
  onBeforeUnmount(() => query?.removeEventListener?.('change', update))
  return fine
}

/**
 * Follows the width `content` needs (an element sized to its content, `width: max-content`)
 * and returns the width for the drawer around it, and whether the rows are wider than that
 * (only then the tree scrolls sideways: while the drawer grows, its rows are wider for a moment
 * and must not flash a scrollbar). `scroller` is the drawer's scrolling box, whose scrollbar
 * needs room too.
 */
export function useFitWidth(
  content: Ref<HTMLElement | null | undefined>,
  scroller: () => HTMLElement | null | undefined,
  enabled: Ref<boolean>,
): { width: Ref<number>; capped: Ref<boolean> } {
  const { width: windowWidth } = useDisplay()
  const needed = ref(TREE_WIDTH.default)
  let observer: ResizeObserver | undefined

  function measure(): void {
    const el = content.value
    if (!el) return
    const box = scroller()
    const gutter = box ? box.offsetWidth - box.clientWidth : 0
    needed.value = Math.ceil(el.getBoundingClientRect().width) + gutter
  }

  watch(
    [content, enabled],
    ([el, on]) => {
      observer?.disconnect()
      observer = undefined
      if (!el || !on || typeof ResizeObserver === 'undefined') return
      observer = new ResizeObserver(measure)
      observer.observe(el)
      measure()
    },
    { immediate: true, flush: 'post' },
  )
  onBeforeUnmount(() => observer?.disconnect())

  const max = computed(() =>
    Math.max(TREE_WIDTH.min, Math.floor(windowWidth.value * TREE_WIDTH.maxShare)),
  )
  return {
    width: computed(() =>
      enabled.value
        ? Math.min(max.value, Math.max(TREE_WIDTH.min, needed.value))
        : TREE_WIDTH.default,
    ),
    capped: computed(() => enabled.value && needed.value > max.value),
  }
}
