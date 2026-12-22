import type { Directive } from 'vue'

/**
 * `v-focus-once`: focuses the field's input when it is mounted. Vuetify's `autofocus` waits until
 * the field first scrolls into view: below the fold, that can take the cursor away from someone who
 * types into another field by then (on phones, the keyboard scrolls the page).
 * `v-focus-once="false"` does nothing.
 */
export const vFocusOnce: Directive<HTMLElement, boolean | undefined> = {
  mounted(el, binding) {
    if (binding.value === false) return
    const input = el.matches('input, textarea') ? el : el.querySelector('input, textarea')
    ;(input as HTMLElement | null)?.focus()
  },
}
