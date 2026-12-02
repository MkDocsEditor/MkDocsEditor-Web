import { readJson, remove, session, writeJson } from '@/services/storage'

/**
 * Kiosk switch (`docs/auth.md`): a shared screen signed in as a kiosk account acts as a family
 * member after they draw their pattern. The app keeps its data per account, so it reloads after a
 * switch; a reload otherwise goes back to the kiosk account.
 */

const SWITCH_KEY = 'mkdocseditor.kioskSwitch'
/** A switch marker older than this is left over, not from the reload right after a switch. */
const SWITCH_MARKER_MS = 60_000

/** Marks the reload that follows a switch, so the start keeps the new user. */
export function markKioskSwitch(now = Date.now()): void {
  writeJson(session(), SWITCH_KEY, now)
}

/** True once after `markKioskSwitch`, on the reload right after it. */
export function takeKioskSwitch(now = Date.now()): boolean {
  const at = readJson<number>(session(), SWITCH_KEY)
  remove(session(), SWITCH_KEY)
  return typeof at === 'number' && now - at >= 0 && now - at < SWITCH_MARKER_MS
}

/** Dots of the 3×3 pattern grid: 0 1 2 / 3 4 5 / 6 7 8. */
export const PATTERN_DOTS = 9
/** The server takes 4 to 9 dots, each once. */
export const PATTERN_MIN_DOTS = 4

/**
 * Adds `dot` to a pattern being drawn. A line straight over a dot not used yet takes it on the
 * way (0 → 2 also takes 1), as on phones. Dots already in the pattern are skipped.
 */
export function addDot(pattern: readonly number[], dot: number): number[] {
  if (dot < 0 || dot >= PATTERN_DOTS || pattern.includes(dot)) return [...pattern]
  const next = [...pattern]
  const last = next.at(-1)
  if (last !== undefined) {
    const dx = (dot % 3) - (last % 3)
    const dy = Math.floor(dot / 3) - Math.floor(last / 3)
    if (dx % 2 === 0 && dy % 2 === 0) {
      const middle = last + (dy / 2) * 3 + dx / 2
      if (!next.includes(middle)) next.push(middle)
    }
  }
  next.push(dot)
  return next
}

export function samePattern(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((dot, i) => dot === b[i])
}

export interface KioskIdleOptions {
  /** The server goes back to the kiosk this long after the last touch. */
  idleMs?: number
  /** Activity touches the server at most this often. */
  touchEveryMs?: number
  /** How long before going back the screen asks whether someone is still there. */
  warnMs?: number
  /** Going back a little before the server does, so a request never runs as the kiosk unseen. */
  marginMs?: number
  now?: () => number
  /** Moves the end of the switch on; false when the switch has ended on the server. */
  touch: () => Promise<boolean>
  /** Seconds left while the warning shows, null when it does not. */
  onWarn: (secondsLeft: number | null) => void
  /** The switch is over (idle, or ended on the server). */
  onExpire: () => void
}

export interface KioskIdle {
  /** A tap, key or scroll on the screen. */
  activity(): void
  /** Called about every second. */
  tick(): void
}

/**
 * The idle clock of a switch: user activity touches the server (throttled), and without one for
 * about `idleMs` the switch ends. Measured from the last touch, as the server does.
 */
export function kioskIdle(options: KioskIdleOptions): KioskIdle {
  const idleMs = options.idleMs ?? 120_000
  const touchEveryMs = options.touchEveryMs ?? 30_000
  const warnMs = options.warnMs ?? 20_000
  const marginMs = options.marginMs ?? 5_000
  const now = options.now ?? Date.now
  let lastTouch = now()
  let touching = false
  let warned: number | null = null
  let over = false

  function expire(): void {
    if (over) return
    over = true
    options.onExpire()
  }

  function warn(seconds: number | null): void {
    if (seconds === warned) return
    warned = seconds
    options.onWarn(seconds)
  }

  return {
    activity() {
      if (over || touching || now() - lastTouch < touchEveryMs) return
      touching = true
      const at = now()
      options
        .touch()
        .then((alive) => {
          if (!alive) expire()
          else lastTouch = at
        })
        // a touch that did not get through: the next activity tries again
        .catch(() => undefined)
        .finally(() => {
          touching = false
          warn(null)
        })
    },
    tick() {
      if (over) return
      const left = lastTouch + idleMs - marginMs - now()
      if (left <= 0) expire()
      else if (left <= warnMs) warn(Math.ceil(left / 1000))
      else warn(null)
    },
  }
}
