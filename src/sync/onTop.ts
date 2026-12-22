import { changesOf, diffForMerge, lineHunks, linesOf, onlyInserts } from './session'
import type { Hunk, TextChange } from './session'
import { countsOf, STARTS_WITH_WORD, tokensOf, WORDS } from './words'

/** How long the check may take whether all that others took away is gone here too. */
const CHECK_SECONDS = 2

/**
 * The changes from `target` to `mine` when the server has an earlier version of my text: all that is
 * gone there is gone here too, in the same place (`isGoneInBoth`), and it has nothing that is not
 * here. So nothing can get lost. Null when that is not so, or not certain.
 *
 * Known limits, all with equal lines next to each other, as nothing tells which one of them somebody
 * changed:
 * - I replace a word in several of them, and the server has a part of that: one can get lost, and
 *   another one be there twice.
 * - The server has my deletion of one of two, and others removed the blank line below: both can be
 *   gone.
 * - Trailing spaces or an indent that others removed in one of two can come back, also with a blank
 *   line between the two.
 */
export function onTop(base: string, mine: string, target: string): TextChange[] | null {
  const count = (text: string) => countsOf(text.match(WORDS) ?? [])
  const there = count(target)
  const own = count(mine)
  for (const [word, n] of count(base)) {
    const left = there.get(word) ?? 0
    // it is gone there, and still here
    if (left < n && (own.get(word) ?? 0) > left) return null
  }
  const onlyAdded = onlyInserts(target, mine)
  const lines = (text: string) => text.split(/\r\n|\n|\r/)
  if (!onlyAdded && !hasInOrder(lines(base), lines(target))) return null
  const until = performance.now() + CHECK_SECONDS * 1000
  if (!isGoneInBoth(new Page(base), new Page(mine), new Page(target), until)) return null
  // when the server only has fewer lines than the base, a diff can cut my edits together with that
  // deletion, in another way than the deletion alone
  return onlyAdded ? changesOf(onlyAdded, target, mine) : diffForMerge(target, mine)
}

/** Whether all of `part` are in `lines`, in the same order. */
function hasInOrder(lines: readonly string[], part: readonly string[]): boolean {
  let found = 0
  for (const line of lines) if (found < part.length && line === part[found]) found++
  return found === part.length
}

/** The lines of a text that are not blank, and how many blank ones are in front of each, and at the end. */
class Page {
  readonly lines: string[] = []
  readonly blanks: number[] = [0]

  constructor(text: string) {
    for (const line of linesOf(text)) {
      if (line.trim()) {
        this.lines.push(line)
        this.blanks.push(0)
      } else this.blanks[this.blanks.length - 1]!++
    }
  }

  /** The parts of this page that differ in `other`, in lines that are not blank; null when out of time. */
  hunksTo(other: Page, until: number): Hunk[] | null {
    return lineHunks(this.lines.join(''), other.lines.join(''), until)
  }
}

/**
 * Whether all that others took away is gone here too, also marks, indents and blank lines: each line
 * of `base` that is not in `target` is not in `mine` either, and where others changed a line, no part
 * that they took out of it is here. Also false when that is not known by `until`.
 */
function isGoneInBoth(base: Page, mine: Page, target: Page, until: number): boolean {
  const own = base.hunksTo(mine, until)
  const theirs = own && base.hunksTo(target, until)
  if (!theirs) return false
  const { lines } = base
  const isGone = lines.map(() => false)
  for (const { fromA, toA } of own) isGone.fill(true, fromA, toA)
  /**
   * Whether this line is gone here, or an equal one next to it, as a diff can take any of them. Each
   * counts for one change of others.
   */
  const takeGone = (line: number) => {
    let at = line
    while (at > 0 && lines[at - 1] === lines[line]) at--
    for (; at < lines.length && lines[at] === lines[line]; at++) {
      if (!isGone[at]) continue
      isGone[at] = false
      return true
    }
    return false
  }
  /**
   * Whether these lines are gone here, as one block, which a diff can also take one or more lines
   * earlier or later. By single lines, a line that is still here could count as gone.
   */
  const takeBlockGone = (from: number, to: number) => {
    const take = () => {
      for (let line = from; line < to; line++) if (!isGone[line]) return false
      isGone.fill(false, from, to)
      return true
    }
    while (from > 0 && lines[from - 1] === lines[to - 1]) {
      from--
      to--
    }
    let isFound = take()
    while (!isFound && to < lines.length && lines[from] === lines[to]) {
      from++
      to++
      isFound = take()
    }
    return isFound
  }
  const takeEachGone = (from: number, to: number) => {
    for (let line = from; line < to; line++) if (!takeGone(line)) return false
    return true
  }
  for (const hunk of theirs) {
    if (performance.now() > until) return false
    const { fromA, toA, fromB, toB } = hunk
    const isDeletion = fromB === toB
    if (!(isDeletion && takeBlockGone(fromA, toA)) && !takeEachGone(fromA, toA)) return false
    if (!isDeletion && !isPartGoneInBoth({ base, mine, target, own, theirs }, hunk)) return false
  }
  return areBlanksGoneInBoth(base, mine, target, placesOf(base, own), placesOf(base, theirs))
}

/** How many lines `hunks` add up to `line` of the base, where none of them is. */
function shiftAt(hunks: readonly Hunk[], line: number): number {
  let shift = 0
  for (const { fromA, toA, fromB, toB } of hunks)
    if (toA <= line) shift += toB - fromB - toA + fromA
  return shift
}

interface Pages {
  base: Page
  mine: Page
  target: Page
  /** What differs from `base` in `mine`, and in `target`. */
  own: readonly Hunk[]
  theirs: readonly Hunk[]
}

/** Whether nothing that others took out of the lines of `hunk`, one of `theirs`, is in these lines here. */
function isPartGoneInBoth({ base, mine, target, own, theirs }: Pages, hunk: Hunk): boolean {
  // up to where no change of either side crosses the edge
  let from = hunk.fromA
  let to = hunk.toA
  let length: number
  do {
    length = to - from
    for (const { fromA, toA } of [...own, ...theirs].filter(
      (h) => h.fromA <= to && h.toA >= from,
    )) {
      from = Math.min(from, fromA)
      to = Math.max(to, toA)
    }
  } while (to - from > length)
  const count = (lines: readonly string[]) => countsOf(lines.flatMap(partsOf))
  const changed = (page: Page, hunks: readonly Hunk[]) => {
    const before = hunks.filter(({ toA }) => toA < from)
    return page.lines.slice(from + shiftAt(before, from), to + shiftAt(hunks, to))
  }
  const before = count(base.lines.slice(from, to))
  const there = count(changed(target, theirs))
  // a word that is new there is here as well, or the texts would not be compared: then it is my own
  // edit. Unless a word of the base is left there: then others can have taken something away next to it
  const isWord = (part: string) => STARTS_WITH_WORD.test(part)
  const isLeft = [...before.keys()].some((part) => isWord(part) && there.has(part))
  const hasNew = [...there].some(([part, n]) => isWord(part) && n > (before.get(part) ?? 0))
  if (!isLeft && hasNew) return true
  const here = count(changed(mine, own))
  return [...before].every(([part, n]) => {
    const left = there.get(part) ?? 0
    return left >= n || (here.get(part) ?? 0) <= left
  })
}

/** The indent of `line`, its words, and each mark; spaces between them do not count. */
function partsOf(line: string): string[] {
  const indent = line.slice(0, line.length - line.trimStart().length)
  return [indent, ...tokensOf(line).filter((token) => token.trim())].filter(Boolean)
}

/**
 * For each line of `page` where it is in the text with `hunks`, -1 when it is gone, then the number of
 * lines there.
 */
function placesOf(page: Page, hunks: readonly Hunk[]): number[] {
  const places: number[] = []
  let shift = 0
  for (const { fromA, toA, toB } of hunks) {
    while (places.length < fromA) places.push(places.length + shift)
    while (places.length < toA) places.push(-1)
    shift = toB - toA
  }
  while (places.length <= page.lines.length) places.push(places.length + shift)
  return places
}

/**
 * Whether the blank lines that others took away are gone here too: as many of them, between each two
 * lines that are still in all texts. One next to a line that others deleted or changed does not count,
 * as it may be here because I added one in that place. `here` and `there` are where the lines of `base`
 * are in `mine` and in `target`.
 */
function areBlanksGoneInBoth(
  base: Page,
  mine: Page,
  target: Page,
  here: readonly number[],
  there: readonly number[],
): boolean {
  const blanksOf = (page: Page, from: number, to: number) => {
    let sum = 0
    for (let line = from; line <= to; line++) sum += page.blanks[line]!
    return sum
  }
  let before = 0
  let gone = 0
  let from = 0
  for (const [line, at] of here.entries()) {
    const blanks = base.blanks[line]!
    before += blanks
    const last = line === 0 ? -1 : there[line - 1]!
    const isNextToLast = there[line]! >= 0 && (line === 0 || last >= 0)
    if (isNextToLast) gone += Math.max(blanks - blanksOf(target, last + 1, there[line]!), 0)
    if (at < 0 || there[line]! < 0) continue
    if (gone > 0 && blanksOf(mine, from, at) > before - gone) return false
    before = 0
    gone = 0
    from = at + 1
  }
  return true
}
