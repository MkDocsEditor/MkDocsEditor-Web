import { applyChanges, diffText } from './session'
import type { TextChange } from './session'

/** Number of characters around a change used to find its place in a changed text. */
const CONTEXT = 40

/** The occurrence of `needle` in `text` closest to `hint`, or -1. */
function nearestIndex(text: string, needle: string, hint: number): number {
  let best = -1
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
    if (best < 0 || Math.abs(i - hint) < Math.abs(best - hint)) best = i
    if (i > hint) break
  }
  return best
}

/**
 * Finds where the text `removed`, which sat between `before` and `after`, is in `text` now.
 * Returns the start index. Text that only exists in `text` (edits by others) is never covered, so
 * a pure insert goes next to its old neighbours instead of replacing what was added there.
 */
function locate(text: string, before: string, removed: string, after: string): number {
  const hint = before.length
  if (text.startsWith(before) && text.startsWith(removed, before.length)) return before.length
  const end = text.length - after.length
  if (
    end - removed.length >= 0 &&
    text.endsWith(after) &&
    text.startsWith(removed, end - removed.length)
  ) {
    return end - removed.length
  }
  const prefix = before.slice(-CONTEXT)
  const suffix = after.slice(0, CONTEXT)
  for (const [needle, offset] of [
    [prefix + removed + suffix, prefix.length],
    [prefix + removed, prefix.length],
    [removed + suffix, 0],
  ] as const) {
    if (!needle) continue
    const index = nearestIndex(text, needle, hint - offset)
    if (index >= 0) return index + offset
  }
  return -1
}

/**
 * Where text that sat between `before` and `after` goes in `text` when `locate` did not find what
 * it replaced: right after the nearest `before` context, else right before the nearest `after`
 * context. The old position counts in another text, so it is only the last resort (clamped).
 * `following` says whether what is in `text` there now (the other version) follows the position.
 */
function anchor(text: string, before: string, after: string): { at: number; following: boolean } {
  if (!before) return { at: 0, following: true }
  if (!after) return { at: text.length, following: false }
  const prefix = before.slice(-CONTEXT)
  const atPrefix = nearestIndex(text, prefix, before.length - prefix.length)
  if (atPrefix >= 0) return { at: atPrefix + prefix.length, following: true }
  const suffix = after.slice(0, CONTEXT)
  const atSuffix = nearestIndex(text, suffix, before.length)
  if (atSuffix >= 0) return { at: atSuffix, following: false }
  return { at: Math.min(before.length, text.length), following: true }
}

/**
 * What each of `changes` (sequential, ascending) does to `base`, in a form that is the same for all
 * changes with the same effect: a diff may put an inserted or a removed line one line break earlier
 * or later, so it is moved to the start of the text as far as that makes no difference.
 */
function effects(base: string, changes: readonly TextChange[]): string[] {
  let shift = 0
  return changes.map(({ from, to, insert }) => {
    let start = from - shift
    let end = to - shift
    shift += insert.length - (to - from)
    let added = insert
    while (end > start && added && base[end - 1] === added.at(-1)) {
      end--
      added = added.slice(0, -1)
    }
    while (end > start && added && base[start] === added[0]) {
      start++
      added = added.slice(1)
    }
    if (start === end) {
      let moved = 0
      const at = (i: number) => added[added.length - 1 - (i % added.length)]
      while (added && start > 0 && base[start - 1] === at(moved)) {
        start--
        moved++
      }
      const cut = added.length - (added ? moved % added.length : 0)
      return JSON.stringify([start, start, added.slice(cut) + added.slice(0, cut)])
    }
    while (!added && start > 0 && base[start - 1] === base[end - 1]) {
      start--
      end--
    }
    return JSON.stringify([start, end, added])
  })
}

/**
 * Leaves out the changes of `unsynced` that `target` has already: the server can have a change
 * whose acknowledgement got lost. It is there when the way from `base` to `target` has a change
 * with the same effect. Anything less certain counts as missing, so a change is rather there twice
 * than lost. Returns the other changes, and the base with those left out.
 */
function withoutKnown(
  base: string,
  unsynced: readonly TextChange[],
  target: string,
): { base: string; missing: TextChange[] } {
  const there = effects(base, diffText(base, target))
  const mine = effects(base, unsynced)
  const known: TextChange[] = []
  const missing: TextChange[] = []
  let shift = 0
  unsynced.forEach((change, i) => {
    const index = there.indexOf(mine[i]!)
    if (index < 0) {
      missing.push(change)
      shift += change.insert.length - (change.to - change.from)
      return
    }
    // each one stands for one change only
    there.splice(index, 1)
    known.push({ ...change, from: change.from - shift, to: change.to - shift })
  })
  return { base: applyChanges(base, known), missing }
}

/**
 * Re-applies `unsynced` (sequential, ascending changes made on top of `base`) to `target`, a text
 * that may differ from `base`. A change that `target` has as well counts once. Each other change is
 * placed by its surrounding text when possible, otherwise next to what is left of that text, or at
 * the same position (clamped). Text is never dropped: neither the inserted text nor text that only
 * exists in `target`. A change whose removed text was changed in `target` therefore only inserts:
 * both versions stay, apart by a line break.
 */
export function rebaseChanges(
  base: string,
  unsynced: readonly TextChange[],
  target: string,
): TextChange[] {
  const result: TextChange[] = []
  let text = target
  const { base: known, missing } = withoutKnown(base, unsynced, target)
  let baseText = known
  for (const change of missing) {
    const before = baseText.slice(0, change.from)
    const removed = baseText.slice(change.from, change.to)
    const after = baseText.slice(change.to)
    const found = locate(text, before, removed, after)
    let next: TextChange
    if (found >= 0) {
      next = { from: found, to: found + removed.length, insert: change.insert }
    } else {
      // Not found: the removed text is gone or changed there, so only insert, next to its
      // context. A replacement then stands next to the other version: a line break keeps the two
      // apart instead of gluing them into one word.
      const { at, following } = anchor(text, before, after)
      let insert = change.insert
      if (removed && insert) insert = following ? `${insert}\n` : `\n${insert}`
      next = { from: at, to: at, insert }
    }
    result.push(next)
    text = applyChanges(text, [next])
    baseText = applyChanges(baseText, [change])
  }
  return result
}
