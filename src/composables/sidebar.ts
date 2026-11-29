import { computed, ref, watch } from 'vue'
import type { Ref, WritableComputedRef } from 'vue'

/**
 * Whether a sidebar is open. `auto` follows the width of the window: open on a wide one if the
 * sidebar is open by default, closed on a narrow one. Opening or closing it by hand sets `open`
 * or `closed`, which holds on any width until the settings reset it.
 */
export type SidebarChoice = 'auto' | 'open' | 'closed'

/** Whether a sidebar with `choice` is open on a `narrow` window. */
export function sidebarShown(
  choice: SidebarChoice,
  narrow: boolean,
  openWhenWide: boolean,
): boolean {
  if (choice === 'auto') return openWhenWide && !narrow
  return choice === 'open'
}

export interface Sidebar {
  /** Bound to the drawer: reading follows the choice, writing is the user's choice. */
  open: WritableComputedRef<boolean>
  /**
   * Closes the sidebar on a narrow window for now, without changing the choice: after the user
   * went somewhere from the overlay.
   */
  dismiss: () => void
}

/**
 * A sidebar that opens and closes with the width (`narrow`) until the user opens or closes it.
 * On a narrow window it covers the page, so it never opens there by itself on loading; it does
 * when the window gets narrow while the user wants it open.
 */
export function useSidebar(
  choice: Ref<SidebarChoice>,
  narrow: Ref<boolean>,
  openWhenWide: boolean,
): Sidebar {
  const dismissed = ref(narrow.value)
  watch(narrow, () => (dismissed.value = false))
  const open = computed<boolean>({
    get: () => !dismissed.value && sidebarShown(choice.value, narrow.value, openWhenWide),
    set: (value) => {
      if (value === open.value) return
      dismissed.value = false
      choice.value = value ? 'open' : 'closed'
    },
  })
  return {
    open,
    dismiss: () => {
      if (narrow.value) dismissed.value = true
    },
  }
}
