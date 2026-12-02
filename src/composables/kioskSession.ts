import { onScopeDispose, ref, watch } from 'vue'

import { ApiError, useAuthApi } from '@/api'
import { kioskIdle, markKioskSwitch } from '@/services/kiosk'
import { useAuthStore } from '@/stores/auth'

/** Starts the app anew, as the user the session has now (the app keeps its data per account). */
function restart(): void {
  window.location.reload()
}

/** After a successful switch: reload as the family member. */
export function reloadAfterSwitch(): void {
  markKioskSwitch()
  restart()
}

/** Ends a switch: the screen is the kiosk again. */
export async function backToKiosk(): Promise<void> {
  try {
    await useAuthApi().kioskReturn()
  } catch {
    // the start of the reload asks again
  }
  restart()
}

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const

/**
 * While a kiosk acts as a family member: taps and keys keep the switch going, about two minutes
 * without any end it. `secondsLeft` is set for the last seconds, for a warning.
 */
export function useKioskSession() {
  const auth = useAuthStore()
  const secondsLeft = ref<number | null>(null)
  let stop: (() => void) | null = null

  function start(): void {
    const idle = kioskIdle({
      async touch() {
        try {
          await useAuthApi().kioskTouch()
          return true
        } catch (error) {
          // 409 `not-acting` (the server restarted, or the time ran out), or the session is gone;
          // offline or a server error: try again with the next tap
          return !(error instanceof ApiError && [401, 403, 409].includes(error.status))
        }
      },
      onWarn: (seconds) => (secondsLeft.value = seconds),
      onExpire: () => void backToKiosk(),
    })
    const onActivity = () => idle.activity()
    for (const name of ACTIVITY_EVENTS) {
      window.addEventListener(name, onActivity, { capture: true, passive: true })
    }
    const timer = setInterval(() => idle.tick(), 1_000)
    stop = () => {
      clearInterval(timer)
      for (const name of ACTIVITY_EVENTS) {
        window.removeEventListener(name, onActivity, { capture: true })
      }
      secondsLeft.value = null
    }
  }

  watch(
    () => auth.kioskAccount !== null,
    (acting) => {
      stop?.()
      stop = null
      if (acting) start()
    },
    { immediate: true },
  )
  onScopeDispose(() => stop?.())

  return { secondsLeft }
}
