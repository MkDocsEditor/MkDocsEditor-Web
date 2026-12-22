import { diffForMerge } from './session'
import type { TextChange } from './session'

/** The most an insert by others can be to go with the text around it that a change removes. */
const MAX_FRAGMENT = 24

/** Letters and digits; everything else separates words. */
const WORDS = /[\p{L}\p{Nd}\p{M}]+/gu

const WORD_CHARACTER = /^[\p{L}\p{Nd}\p{M}]$/u

/** Where the letters and digits at the end of `text` start. */
function endingWord(text: string): number {
  let at = text.length
  while (at > 0) {
    // both halves of a surrogate pair
    const before = /[\udc00-\udfff]/.test(text[at - 1]!) && at > 1 ? at - 2 : at - 1
    if (!WORD_CHARACTER.test(text.slice(before, at))) break
    at = before
  }
  return at
}

interface Range {
  from: number
  to: number
}

/** A word or less: without white space, so no line break and no second word. */
const isFragment = (text: string) =>
  text.length > 0 && text.length <= MAX_FRAGMENT && !/\s/.test(text)

/** What keeps two versions of the same words apart, `mine` right before `theirs`. */
function separator(mine: string, theirs: string): string {
  if (!mine || !theirs || /\s$/.test(mine) || /^\s/.test(theirs)) return ''
  return mine.includes('\n') || theirs.includes('\n') ? '\n' : ' '
}

/** Sequential, ascending changes with their positions in the text before all of them. */
function inBase(changes: readonly TextChange[]): TextChange[] {
  let shift = 0
  return changes.map(({ from, to, insert }) => {
    const change = { from: from - shift, to: to - shift, insert }
    shift += insert.length - (to - from)
    return change
  })
}

/**
 * What each of `changes` does to `base`, in a form that is the same for all changes with the same
 * effect: a diff may put an inserted or a removed line one line break earlier or later, so it is
 * moved to the start of the text as far as that makes no difference.
 */
function effects(base: string, changes: readonly TextChange[]): string[] {
  return changes.map((change) => {
    let start = change.from
    let end = change.to
    let added = change.insert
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
 * The part of each of `words` that `changes` replace, by the index of the word; it takes the word
 * as a whole, so it does not depend on what a diff kept in it. Words that only got something
 * inserted are not in it, and those that are gone only `withGone`.
 */
function replacedParts(
  base: string,
  words: readonly Range[],
  changes: readonly TextChange[],
  withGone: boolean,
): Map<number, Range> {
  const parts = new Map<number, Range>()
  let first = 0
  words.forEach((word, index) => {
    while (first < changes.length && changes[first]!.to < word.from) first++
    let version = ''
    let position = word.from
    let part = { from: word.to, to: word.from }
    let within = true
    for (let i = first; i < changes.length && changes[i]!.from <= word.to; i++) {
      const { from, to, insert } = changes[i]!
      // text inserted right before or after the word is a part of it as far as it is glued to it
      if (from === to && from === word.from) {
        version += insert.slice(endingWord(insert))
      } else if (from === to && from === word.to) {
        version += base.slice(position, from) + /^[\p{L}\p{Nd}\p{M}]*/u.exec(insert)![0]
        position = from
      } else if (from < word.to && to > word.from) {
        within &&= from >= word.from && to <= word.to
        version += base.slice(position, Math.max(position, from)) + insert
        position = Math.min(to, word.to)
        part = { from: Math.min(part.from, Math.max(from, word.from)), to: position }
      }
    }
    version += base.slice(position, word.to)
    if (within) part = changedPart(base, word, version)
    if ((version || withGone) && part.from < part.to) parts.set(index, part)
  })
  return parts
}

/** The part of `word` that is different in `version`: without the same end, then the same start. */
function changedPart(base: string, word: Range, version: string): Range {
  let { from, to } = word
  let end = version.length
  while (to > from && end > 0 && base[to - 1] === version[end - 1]) {
    to--
    end--
  }
  while (from < to && from - word.from < end && base[from] === version[from - word.from]) from++
  return { from, to }
}

/**
 * The words that both replaced; `others` may also have removed them. A diff keeps the letters that
 * two words share: with "Birne" changed to "Kirsche" here and to "Banane" there, the letters would
 * mix, and 10 changed to 15 and to 20 would be 25. Changes apart from each other in a word do not
 * count, like two corrected typos.
 */
function replacedByBoth(
  base: string,
  mine: readonly TextChange[],
  others: readonly TextChange[],
): Range[] {
  const words = Array.from(base.matchAll(WORDS), ({ index, 0: word }) => ({
    from: index,
    to: index + word.length,
  }))
  const theirs = replacedParts(base, words, others, true)
  return Array.from(replacedParts(base, words, mine, false)).flatMap(([index, part]) => {
    const other = theirs.get(index)
    return other && other.from <= part.to && part.from <= other.to ? [words[index]!] : []
  })
}

/** `changes` of `base`, where those that change one of `words` replace it as a whole. */
function withWhole(
  base: string,
  changes: readonly TextChange[],
  words: readonly Range[],
): TextChange[] {
  const ranges: Range[] = []
  let i = 0
  for (const { from, to } of changes) {
    const range = { from, to }
    while (i < words.length && words[i]!.to < from) i++
    for (let j = i; j < words.length && words[j]!.from <= to; j++) {
      range.from = Math.min(range.from, words[j]!.from)
      range.to = Math.max(range.to, words[j]!.to)
    }
    const last = ranges.at(-1)
    if (last && range.from <= last.to) last.to = range.to
    else ranges.push(range)
  }
  let next = 0
  return ranges.map(({ from, to }) => {
    let insert = ''
    let position = from
    for (; next < changes.length && changes[next]!.to <= to; next++) {
      const change = changes[next]!
      insert += base.slice(position, change.from) + change.insert
      position = change.to
    }
    return { from, to, insert: insert + base.slice(position, to) }
  })
}

/**
 * Leaves out the changes of `mine` that are in `others` too: the server can have a change whose
 * acknowledgement got lost. Anything less certain than the same effect counts as missing, so a
 * change is rather there twice than lost. All positions are those in `base`.
 */
function withoutKnown(
  base: string,
  mine: readonly TextChange[],
  others: readonly TextChange[],
): TextChange[] {
  const there = effects(base, others)
  const effect = effects(base, mine)
  return mine.filter((_, i) => {
    const index = there.indexOf(effect[i]!)
    // each one stands for one change only
    if (index >= 0) there.splice(index, 1)
    return index < 0
  })
}

/**
 * Re-applies `unsynced` (sequential, ascending changes made on top of `base`, of `diffForMerge`) to
 * `target`, a text that others changed from the same `base`. The changes from `base` to `target`
 * tell where each one goes. The Android app has the same rules (`TextRebase.kt`):
 *
 * - A change that `target` has as well counts once.
 * - New text goes before what others inserted at the same place, and before what they put in the
 *   place of the text around it. What replaces text stays behind what they inserted before that.
 * - When both replaced the same word, both versions of the word stay, apart by a space, or by a line
 *   break when one of them has one. So do several versions of others in one replacement.
 * - Only text of `base` is removed. What others inserted into it stays, after the new text. But a
 *   word or less goes with the text on both sides of it that is only removed: a deleted line leaves
 *   no corrected typo behind.
 */
export function rebaseChanges(
  base: string,
  unsynced: readonly TextChange[],
  target: string,
): TextChange[] {
  if (unsynced.length === 0) return []
  const changed = inBase(diffForMerge(base, target))
  const missing = withoutKnown(base, inBase(unsynced), changed)
  const words = replacedByBoth(base, missing, changed)
  const others = withWhole(base, changed, words)
  /** How far the changes before each one of `others` move the text. */
  const shifts = [0]
  for (const { from, to, insert } of others) {
    shifts.push(shifts.at(-1)! + insert.length - (to - from))
  }

  const result: TextChange[] = []
  let shift = 0
  const push = (at: number, length: number, insert: string) => {
    result.push({ from: at + shift, to: at + shift + length, insert })
    shift += insert.length - length
  }

  let first = 0
  for (const change of withWhole(base, missing, words)) {
    // the first one that is not entirely before: only an insert right there is not when this is one
    for (; first < others.length; first++) {
      const { from, to } = others[first]!
      if (to > change.from || (from === change.from && change.from === change.to)) break
    }
    let i = first
    const at = Math.min(change.from, others[i]?.from ?? change.from) + shifts[i]!

    const versions = words.some(({ from, to }) => from >= change.from && to <= change.to)
    let insert = change.insert
    /** What is left of the removed text in `target`, and what keeps the versions around it apart. */
    const removed: { at: number; length: number; insert: string }[] = []
    /** The version that the next one comes to stand behind. */
    let version = { text: change.insert, mine: true }
    let position = change.from
    for (; i < others.length && others[i]!.from < change.to; i++) {
      const other = others[i]!
      const enclosed = !change.insert && other.from > change.from && other.to < change.to
      const at = position + shifts[i]!
      if (enclosed && isFragment(other.insert)) {
        const length = other.from - position + other.insert.length
        removed.push({ at, length, insert: '' })
      } else {
        const between = versions ? separator(version.text, other.insert) : ''
        if (version.mine) insert += between
        if (other.from > position) {
          const length = other.from - position
          removed.push({ at, length, insert: version.mine ? '' : between })
        }
        if (other.insert) version = { text: other.insert, mine: false }
      }
      position = other.to
    }
    if (position < change.to) {
      removed.push({ at: position + shifts[i]!, length: change.to - position, insert: '' })
    }

    const length = removed[0]?.at === at ? removed.shift()!.length : 0
    if (length > 0 || insert) push(at, length, insert)
    for (const rest of removed) push(rest.at, rest.length, rest.insert)
  }
  return result
}
