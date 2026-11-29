/**
 * Where the labels of others are, above or below their cursor, and how visible they are, so they
 * stay calm while somebody writes fast: the calm label (R9) of KodeEditor's docs/reveal.md, with
 * its numbers (`RemoteLabelMotion`).
 *
 * - A label goes below its cursor at once when it must, and back above only after its writer
 *   rested for `REST_MS` or jumped, so a writer who wraps rows quickly switches it at most once
 *   per run of writing.
 * - A change of the side moves the label in `SIDE_MS` with the cubic ease-out, from where it is.
 * - After `STEADY_MS` of writing without a rest, the label fades down to `DIM_ALPHA`. A rest, a
 *   jump or a cursor that comes into view shows it again.
 * - A label that covers the cursor of the person here fades down too; a mouse over a label or its
 *   cursor (`HOVER_SLACK` around them) shows it.
 * - A label is short `SHORT_AFTER_MS` after it was shown in full: the picture (or the initials)
 *   only, so that the names of others do not cover the text all the time. It shows in full when
 *   its cursor appears, jumps or comes into view, and while the mouse is over it.
 *
 * Without animations, a label takes the side its cursor needs and is shown; it gets short the
 * same, but a jump does not show it in full (every move is one then). Times are those of the
 * frames (`frameNow`).
 */
export const REST_MS = 2_000
export const STEADY_MS = 1_000
export const SIDE_MS = 120
export const LABEL_FADE_MS = 200
export const DIM_ALPHA = 0.35
export const HOVER_SLACK = 8
export const SHORT_AFTER_MS = 3_000

export interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

interface Label {
  /** Whether it is below its cursor, or goes there. */
  below: boolean
  /** Placed before: the first place and a jump decide the side and the alpha at once. */
  placed: boolean
  /** A jump that the next place takes its side from. */
  jumped: boolean
  /** Where it was between above (0) and below (1) when the side changed, and when. */
  sideFrom: number
  sideStart: number | null
  /** The last new place of its cursor, and when the run of writing started. */
  movedAt: number | null
  runStart: number | null
  /** Its cursor was out of view: it starts a new run when it comes back. */
  unseen: boolean
  alphaFrom: number
  alphaTarget: number
  alphaStart: number | null
  /** When it was last shown in full for a reason: it gets short `SHORT_AFTER_MS` later. */
  shownAt: number | null
  short: boolean
}

const easeOut = (t: number) => 1 - (1 - t) ** 3
const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const inflate = (box: Box, by: number): Box => ({
  left: box.left - by,
  top: box.top - by,
  right: box.right + by,
  bottom: box.bottom + by,
})
const contains = (box: Box, x: number, y: number) =>
  x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
const overlaps = (a: Box, b: Box) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

export interface LabelPlace {
  /** Its cursor, where it is drawn. */
  caret: Box
  width: number
  height: number
  /** Where the label starts. */
  x: number
  /** The same when it is short; without them the full ones. */
  shortWidth?: number
  shortX?: number
  /** Whether it must be below its cursor now; else it is above. */
  below: boolean
  inView: boolean
  /** The cursor of the person here, where it is drawn; null without one. */
  localCaret: Box | null
  /** Where the mouse is, null without one over the text. */
  hover: { x: number; y: number } | null
}

export class LabelMotion {
  private labels = new Map<string, Label>()

  /** Keeps the labels of `keys` only. */
  retain(keys: ReadonlySet<string>): void {
    for (const key of this.labels.keys()) if (!keys.has(key)) this.labels.delete(key)
  }

  private label(key: string): Label {
    let label = this.labels.get(key)
    if (!label) {
      label = {
        below: false,
        placed: false,
        jumped: false,
        sideFrom: 0,
        sideStart: null,
        movedAt: null,
        runStart: null,
        unseen: false,
        alphaFrom: 1,
        alphaTarget: 1,
        alphaStart: null,
        shownAt: null,
        short: false,
      }
      this.labels.set(key, label)
    }
    return label
  }

  /** The first cursor of `key` got a new place at `now`; `jumped` if it did not glide there. */
  moved(key: string, jumped: boolean, now: number): void {
    const label = this.label(key)
    const rested = label.movedAt === null || now - label.movedAt >= REST_MS
    if (jumped) {
      // the place takes its side from it, and the run of writing starts anew
      label.jumped = true
      label.runStart = now
    } else if (rested || label.runStart === null) label.runStart = now
    label.movedAt = now
  }

  /**
   * Places the label of `key` at `now`: where its top is, relative to the top of its cursor's box
   * above (`caret.top - height`) as 0, how visible it is, and whether it is short.
   */
  place(
    key: string,
    place: LabelPlace,
    now: number,
    animate: boolean,
  ): { y: number; alpha: number; short: boolean } {
    const label = this.label(key)
    const { caret, height } = place
    const above = caret.top - height
    if (!animate) {
      if (label.shownAt === null || !place.inView) label.shownAt = now
      label.below = place.below
      label.placed = false
      label.jumped = false
      label.alphaFrom = label.alphaTarget = 1
      label.alphaStart = null
      label.sideStart = null
      const y = place.below ? caret.bottom : above
      return { y, alpha: 1, short: this.shorten(label, place, y, now) }
    }
    const rested = label.movedAt === null || now - label.movedAt >= REST_MS
    const first = !label.placed
    if (first || label.jumped) {
      label.shownAt = now
      label.placed = true
      label.jumped = false
      label.below = place.below
      label.sideStart = null
    } else if (place.below !== label.below && (place.below || rested)) {
      label.sideFrom = this.side(label, now)
      label.below = place.below
      label.sideStart = now
    }
    const y = lerp(above, caret.bottom, this.side(label, now))
    if (!place.inView) label.unseen = true
    else if (label.unseen) {
      label.unseen = false
      label.runStart = now
      label.shownAt = now
    }
    const hovered = this.hovered(label, place, y)
    const short = this.shorten(label, place, y, now)
    const box = this.box(label, place, y)
    const steady = !rested && label.runStart !== null && now - label.runStart >= STEADY_MS
    const target = hovered
      ? 1
      : // only faded down: a label that comes and goes as it passes the cursor would be noise
        steady || (place.localCaret && overlaps(box, place.localCaret))
        ? DIM_ALPHA
        : 1
    if (first) {
      label.alphaFrom = label.alphaTarget = target
      label.alphaStart = null
    } else if (target !== label.alphaTarget) {
      label.alphaFrom = this.alpha(label, now)
      label.alphaTarget = target
      label.alphaStart = now
    }
    return { y, alpha: this.alpha(label, now), short }
  }

  /** Where the label is at `y`, as long as it is now. */
  private box(label: Label, place: LabelPlace, y: number): Box {
    const x = label.short ? (place.shortX ?? place.x) : place.x
    const width = label.short ? (place.shortWidth ?? place.width) : place.width
    return { left: x, top: y, right: x + width, bottom: y + place.height }
  }

  private hovered(label: Label, place: LabelPlace, y: number): boolean {
    const hover = place.hover
    return (
      !!hover &&
      (contains(inflate(this.box(label, place, y), HOVER_SLACK), hover.x, hover.y) ||
        contains(inflate(place.caret, HOVER_SLACK), hover.x, hover.y))
    )
  }

  /** Whether the label is short now: shown in full long enough, and not under the mouse. */
  private shorten(label: Label, place: LabelPlace, y: number, now: number): boolean {
    if (this.hovered(label, place, y)) label.shownAt = now
    label.short = label.shownAt !== null && now - label.shownAt >= SHORT_AFTER_MS
    return label.short
  }

  /** Whether a label moves or fades at `now`: frames are needed then. */
  busy(now: number): boolean {
    for (const label of this.labels.values()) {
      if (label.sideStart !== null && now - label.sideStart < SIDE_MS) return true
      if (label.alphaStart !== null && now - label.alphaStart < LABEL_FADE_MS) return true
    }
    return false
  }

  /**
   * How long after `now` a label changes next without anything else happening (its writer rests,
   * has written steadily for long enough, or it was shown in full long enough), null if none waits
   * for that.
   */
  waitMs(now: number): number | null {
    let next = Infinity
    for (const label of this.labels.values()) {
      if (!label.short && label.shownAt !== null)
        next = Math.min(next, label.shownAt + SHORT_AFTER_MS)
      if (label.movedAt === null || now - label.movedAt >= REST_MS) continue
      next = Math.min(next, label.movedAt + REST_MS)
      if (label.runStart !== null && now - label.runStart < STEADY_MS)
        next = Math.min(next, label.runStart + STEADY_MS)
    }
    return next === Infinity ? null : Math.max(0, next - now)
  }

  /** Where the label is between above (0) and below (1). */
  private side(label: Label, now: number): number {
    const target = label.below ? 1 : 0
    if (label.sideStart === null) return target
    const t = Math.min(1, Math.max(0, (now - label.sideStart) / SIDE_MS))
    if (t >= 1) label.sideStart = null
    return lerp(label.sideFrom, target, easeOut(t))
  }

  private alpha(label: Label, now: number): number {
    if (label.alphaStart === null) return label.alphaTarget
    const t = Math.min(1, Math.max(0, (now - label.alphaStart) / LABEL_FADE_MS))
    if (t >= 1) {
      label.alphaStart = null
      label.alphaFrom = label.alphaTarget
    }
    return lerp(label.alphaFrom, label.alphaTarget, t)
  }
}
