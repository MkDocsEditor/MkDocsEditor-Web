import { applyChanges, changesOf, diffForMerge, onlyInserts } from './session'
import type { TextChange } from './session'

/** The most an insert by others can be to go with the text around it that a change removes. */
const MAX_FRAGMENT = 24

/** Letters and digits; everything else separates words. */
const WORDS = /[\p{L}\p{Nd}\p{M}]+/gu

const STARTING_WORD = /^[\p{L}\p{Nd}\p{M}]*/u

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

/** The most of a line on each side of a change that is searched for the next word. */
const MAX_AROUND = 200

/**
 * The words of `range` in `base` with the word before them, and with the one after them, as pairs in
 * the order of the text: as far as `within` and the line have them.
 */
function wordsAround(base: string, range: Range, within: Range): [string, string][] {
  const before = base.slice(Math.max(within.from, range.from - MAX_AROUND), range.from)
  const after = base.slice(range.to, Math.min(within.to, range.to + MAX_AROUND))
  const last = before.slice(before.lastIndexOf('\n') + 1)
  const [first = ''] = after.split('\n')
  const start = endingWord(last)
  const [rest = ''] = /^[\p{L}\p{Nd}\p{M}]*/u.exec(first) ?? []
  const text = (last.slice(start) + base.slice(range.from, range.to) + rest).trim()
  const previous = last.slice(0, start).match(WORDS)?.at(-1)
  const next = first.slice(rest.length).match(WORDS)?.[0]
  if (!text) return previous && next ? [[previous, next]] : []
  if (!previous && !next) return [[text, '']]
  const pairs: [string, string][] = []
  if (previous) pairs.push([previous, text])
  if (next) pairs.push([text, next])
  return pairs
}

/** Whether `line` has `one`, and `other` somewhere after it. */
function hasInOrder(line: string, [one, other]: readonly [string, string]): boolean {
  const at = line.indexOf(one)
  return at >= 0 && line.includes(other, at + one.length)
}

const STARTS_WITH_WORD = /^[\p{L}\p{Nd}\p{M}]/u
const ENDS_WITH_WORD = /[\p{L}\p{Nd}\p{M}]$/u

/**
 * Whether `theirs` goes before `mine`, both inserted into `base` at `at`: only when it goes on with
 * the word before that place and `mine` does not, or `mine` starts the word after it and `theirs`
 * does not. "6 Liter" and "65" become "65 Liter".
 */
function goesFirst(base: string, at: number, mine: string, theirs: string): boolean {
  const isAfterWord = ENDS_WITH_WORD.test(base.slice(Math.max(at - 2, 0), at))
  const isBeforeWord = STARTS_WITH_WORD.test(base.slice(at, at + 2))
  const continues = (text: string) => isAfterWord && STARTS_WITH_WORD.test(text)
  const leadsOn = (text: string) => isBeforeWord && ENDS_WITH_WORD.test(text)
  const forTheirs = Number(continues(theirs)) + Number(leadsOn(mine))
  const forMine = Number(continues(mine)) + Number(leadsOn(theirs))
  return forTheirs > forMine
}

/** Whether `change` only puts lines between others. */
const isNewLine = (base: string, { from, to, insert }: TextChange) =>
  from === to && insert.endsWith('\n') && (from === 0 || base[from - 1] === '\n')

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
 * What `change` does to `base`, in a form that is the same for all changes with the same effect: a
 * diff may put an inserted or a removed line one line break earlier or later, so it is moved to
 * the start of the text as far as that makes no difference.
 */
function normalized(base: string, change: TextChange): TextChange {
  let { from, to, insert } = change
  while (to > from && insert && base[to - 1] === insert.at(-1)) {
    to--
    insert = insert.slice(0, -1)
  }
  while (to > from && insert && base[from] === insert[0]) {
    from++
    insert = insert.slice(1)
  }
  if (from === to) {
    let moved = 0
    while (insert && from > 0 && base[from - 1] === insert.at(-1 - (moved % insert.length))) {
      from--
      moved++
    }
    return { from, to: from, insert: rotated(insert, -moved) }
  }
  while (!insert && from > 0 && base[from - 1] === base[to - 1]) {
    from--
    to--
  }
  return { from, to, insert }
}

/** `text` with its first `by` characters at its end, or its last ones at its start. */
function rotated(text: string, by: number): string {
  if (!text) return text
  const cut = ((by % text.length) + text.length) % text.length
  return text.slice(cut) + text.slice(0, cut)
}

/**
 * The part of each of `words` that `changes` replace, by the index of the word; it takes the word
 * as a whole, so it does not depend on what a diff kept in it. Words that only got something
 * inserted, or that are gone, are only in it when `changes` are those of others.
 */
function replacedParts(
  base: string,
  words: readonly Range[],
  changes: readonly TextChange[],
  isOthers: boolean,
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
        // what a change replaces as a whole has nothing that stayed
        within &&= from >= word.from && to <= word.to && to - from < word.to - word.from
        version += base.slice(position, Math.max(position, from)) + insert
        position = Math.min(to, word.to)
        part = { from: Math.min(part.from, Math.max(from, word.from)), to: position }
      }
    }
    version += base.slice(position, word.to)
    if (within) part = changedPart(base, word, version)
    const isAdded = isOthers && version !== base.slice(word.from, word.to)
    if (part.from < part.to ? version || isOthers : isAdded) parts.set(index, part)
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
    const word = words[index]!
    if (!other || other.from > part.to || part.from > other.to) return []
    // what others only added to a word stays with it when that is a new word here
    const isNew = part.from === word.from && part.to === word.to
    return other.from < other.to || isNew ? [word] : []
  })
}

/** A change, and where its insert is in the text with all changes. */
interface Placed extends TextChange {
  start: number
  end: number
}

/**
 * `mine`, where a new word has no letters that stayed in it by chance (less than half of it, or of
 * the old word), if others changed something there: their text would get into my word. "Saft" in
 * place of "Milch" and "Brot" keeps the "t", and a new line before "Brot" would come before it.
 */
function withoutChance(
  base: string,
  mine: readonly TextChange[],
  others: readonly TextChange[],
): TextChange[] {
  let text = ''
  let position = 0
  const placed = mine.map((change): Placed => {
    text += base.slice(position, change.from)
    const start = text.length
    text += change.insert
    position = change.to
    return { ...change, start, end: text.length }
  })
  text += base.slice(position)

  const result: Placed[] = []
  let next = 0
  let other = 0
  for (const { index: start, 0: word } of text.matchAll(WORDS)) {
    const end = start + word.length
    while (next < placed.length && placed[next]!.end < start) result.push(placed[next++]!)
    if (next === placed.length) break
    let after = next
    while (after < placed.length && placed[after]!.start <= end) after++
    const near = placed.slice(next, after)
    // the one before can be a part of the last word already
    const [one] = near
    const last = near.at(-1)
    // nothing of the old text is gone: it did not make room for a new word
    if (near.every(({ from, to }) => from === to)) continue
    const olds = byChance(base, near, start, end)
    if (!one || !last || olds.length === 0) continue
    const from = one.from - Math.max(one.start - start, 0)
    const to = last.to + Math.max(end - last.end, 0)
    while (other < others.length && others[other]!.to < from) other++
    let isTouched = false
    for (let i = other; i < others.length && others[i]!.from <= to; i++) {
      const { from: at, to: until } = others[i]!
      // two that replaced the same word have their own rules
      isTouched ||= at === until || !olds.some((old) => old.from <= at && until <= old.to)
    }
    if (!isTouched) continue
    const whole = { start: Math.min(one.start, start), end: Math.max(last.end, end) }
    placed[after - 1] = { from, to, insert: text.slice(whole.start, whole.end), ...whole }
    next = after - 1
  }
  return [...result, ...placed.slice(next)].map(({ from, to, insert }) => ({ from, to, insert }))
}

/**
 * The old words of which little is in the new one from `start` to `end`, with the changes `near`;
 * none when it is an old word that only changed.
 */
function byChance(base: string, near: readonly Placed[], start: number, end: number): Range[] {
  const olds: (Range & { stayed: number })[] = []
  const keep = (from: number, to: number) => {
    if (from >= to) return
    const left = base.slice(Math.max(from - MAX_AROUND, 0), from)
    const right = STARTING_WORD.exec(base.slice(to, to + MAX_AROUND))![0]
    const word = { from: from - (left.length - endingWord(left)), to: to + right.length }
    const last = olds.at(-1)
    if (last?.from === word.from) last.stayed += to - from
    else olds.push({ ...word, stayed: to - from })
  }
  let typed = 0
  near.forEach((change, i) => {
    const before = near[i - 1]
    keep(before ? before.to : change.from - Math.max(change.start - start, 0), change.from)
    typed += Math.min(change.end, end) - Math.max(change.start, start)
  })
  const last = near.at(-1)
  if (last) keep(last.to, last.to + Math.max(end - last.end, 0))
  // when all of an old word is there, I only added to it
  const isChanged = olds.some(
    ({ from, to, stayed }) =>
      stayed === to - from || 2 * stayed >= Math.max(to - from, end - start),
  )
  return typed > 0 && !isChanged ? olds : []
}

/** `changes` of `base`, where those that change one of `words` replace it as a whole. */
function withWhole(
  base: string,
  changes: readonly TextChange[],
  words: readonly Range[],
): TextChange[] {
  const ranges: (Range & { changes: TextChange[] })[] = []
  let i = 0
  for (const change of changes) {
    const range = { from: change.from, to: change.to, changes: [change] }
    while (i < words.length && words[i]!.to < change.from) i++
    for (let j = i; j < words.length && words[j]!.from <= change.to; j++) {
      range.from = Math.min(range.from, words[j]!.from)
      range.to = Math.max(range.to, words[j]!.to)
    }
    const last = ranges.at(-1)
    // an insert right behind removed text stays on its own: others may have changed that text
    if (last && range.from < last.to) {
      last.to = range.to
      last.changes.push(change)
    } else ranges.push(range)
  }
  return ranges.map(({ from, to, changes }) => {
    let insert = ''
    let position = from
    for (const change of changes) {
      insert += base.slice(position, change.from) + change.insert
      position = change.to
    }
    return { from, to, insert: insert + base.slice(position, to) }
  })
}

/**
 * The changes of `mine` that are in `others` too, as pairs of their indexes: the server can have a
 * change whose acknowledgement got lost. Anything less certain than the same effect is not one, so
 * a change is rather there twice than lost. All positions are those in `base`.
 */
function sameChanges(
  base: string,
  mine: readonly TextChange[],
  others: readonly TextChange[],
): Map<number, number> {
  const effect = (change: TextChange) => {
    const { from, to, insert } = normalized(base, change)
    return JSON.stringify([from, to, insert])
  }
  const there = others.map(effect)
  const pairs = new Map<number, number>()
  mine.forEach((change, i) => {
    const index = there.indexOf(effect(change))
    if (index < 0) return
    pairs.set(i, index)
    // each one stands for one change only
    there[index] = ''
  })
  return pairs
}

/** An insert at `from`, which could as well be, moved along equal text, anywhere up to `to`. */
interface Insert extends Range {
  insert: string
}

/**
 * Each of `changes` that only inserts something. It can be moved up to the next change on both
 * sides, not past it.
 */
function insertsOf(base: string, changes: readonly TextChange[]): (Insert | null)[] {
  return changes.map((change, i) => {
    const { from: first, to: end, insert } = normalized(base, change)
    if (first !== end || !insert) return null
    let last = first
    while (last < base.length && base[last] === insert[(last - first) % insert.length]) last++
    const from = Math.max(first, changes[i - 1]?.to ?? 0)
    const to = Math.min(last, changes[i + 1]?.from ?? base.length)
    return { from, to, insert: rotated(insert, from - first) }
  })
}

/**
 * The changes from `target` to `mine` when `mine` only adds words to it and has nothing of what is
 * gone there: the server has an earlier version of my text, and nothing can get lost.
 */
function onTop(base: string, mine: string, target: string): TextChange[] | null {
  const count = (text: string) => {
    const counts = new Map<string, number>()
    for (const [word] of text.matchAll(WORDS)) counts.set(word, (counts.get(word) ?? 0) + 1)
    return counts
  }
  const there = count(target)
  const own = count(mine)
  let isWordGone = false
  for (const [word, n] of count(base)) {
    const left = there.get(word) ?? 0
    if (left >= n) continue
    // it is gone there, and still here
    if ((own.get(word) ?? 0) > left) return null
    isWordGone = true
  }
  // others only took marks or white space away, like the ** around a word, or an indent
  if (!isWordGone && !onlyInserts(base, target)) return null
  const diffs = onlyInserts(target, mine)
  return diffs && changesOf(diffs, target, mine)
}

/** What an insert of mine and one of others in the same place have in common, if anything. */
interface Common {
  at: number
  part: string
  /** What is only in mine, around the part. */
  before: string
  after: string
}

/**
 * Compares the inserts in all places where both can be, and takes the first where it fits. Not
 * inside an emoji: there, both have halves of others at their ends, which can be equal by chance.
 */
function commonInsert(base: string, mine: Insert, theirs: Insert): Common | null {
  const isMineShorter = mine.insert.length < theirs.insert.length
  const shorter = isMineShorter ? mine : theirs
  // white space alone does not tell that it is the same text
  if (!shorter.insert.trim()) return null
  for (let at = Math.max(mine.from, theirs.from); at <= Math.min(mine.to, theirs.to); at++) {
    if (/^[\ud800-\udbff][\udc00-\udfff]$/.test(base.slice(Math.max(at - 1, 0), at + 1))) continue
    const own = rotated(mine.insert, at - mine.from)
    const part = rotated(theirs.insert, at - theirs.from)
    // letters that go on with a word are no part of text next to it: "die" to "dier" and "die gern"
    if (isMineShorter ? goesFirst(base, at, part, own) : goesFirst(base, at, own, part)) continue
    if (part.includes(own)) return { at, part, before: '', after: '' }
    const start = own.indexOf(part)
    if (start < 0) continue
    return { at, part, before: own.slice(0, start), after: own.slice(start + part.length) }
  }
  return null
}

/**
 * Counts what `mine` and `others` have in common as a part of the base: a change that is in both,
 * and an insert that is a part of the other one's insert in the same place. The server got one
 * part of the text before the connection broke, so only what is around it is new. Everything the
 * server has stays, and what someone deleted from its part meanwhile comes back.
 */
function withoutKnown(
  base: string,
  mine: readonly TextChange[],
  others: readonly TextChange[],
): { base: string; mine: TextChange[]; others: TextChange[] } {
  const same = sameChanges(base, mine, others)
  const known = new Set(same.values())
  const missing = mine.filter((_, i) => !same.has(i))
  const theirs = insertsOf(base, others)

  const result = { base: '', mine: [] as TextChange[], others: [] as TextChange[] }
  let position = 0
  let shift = 0
  let next = 0
  let first = 0
  const shifted = ({ from, to, insert }: TextChange) => ({
    from: from + shift,
    to: to + shift,
    insert,
  })
  insertsOf(base, missing).forEach((insert, i) => {
    while (insert && first < others.length && others[first]!.to < insert.from) {
      if ((theirs[first]?.to ?? 0) >= insert.from) break
      first++
    }
    for (let j = Math.max(first, next); insert && j < others.length; j++) {
      if ((theirs[j] ?? others[j]!).from > insert.to) break
      const other = theirs[j]
      const common = other && !known.has(j) ? commonInsert(base, insert, other) : null
      if (!common) continue
      const { at, before, part, after } = common
      result.others.push(...others.slice(next, j).map(shifted))
      next = j + 1
      result.base += base.slice(position, at) + part
      position = at
      const start = at + shift
      const end = start + part.length
      if (before) result.mine.push({ from: start, to: start, insert: before })
      if (after) result.mine.push({ from: end, to: end, insert: after })
      shift += part.length
      return
    }
    result.mine.push(shifted(missing[i]!))
  })
  result.others.push(...others.slice(next).map(shifted))
  result.base += base.slice(position)
  return result
}

/**
 * Re-applies `unsynced` (sequential, ascending changes made on top of `synced`, of `diffForMerge`) to
 * `target`, a text that others changed from the same `synced`. The changes from there to `target`
 * tell where each one goes. The Android app has the same rules (`TextRebase.kt`):
 *
 * - When my text has all of `target` in it, in order, and no word that is gone there, my text is the
 *   result: the server has an earlier version of it (`onTop`).
 * - A change that `target` has as well counts once. So does new text of which `target` has a part in
 *   the same place, or the other way round, unless the shorter one is only white space.
 * - New text goes before what others inserted at the same place, and before what they put in the
 *   place of the text around it. But of two inserts, one that continues the word before it goes
 *   first, and one that continues in the word after it goes last (`goesFirst`). What replaces text stays behind what they inserted before that.
 * - When both replaced the same word, both versions of the word stay, apart by a space, or by a line
 *   break when one of them has one. So do several versions of others in one replacement.
 * - Only text of `synced` is removed. What others inserted into it stays, after the new text. But a
 *   word or less goes with the text on both sides of it that is only removed: a deleted line leaves
 *   no corrected typo behind.
 * - A removed line stays as a whole, with the change of others, when a part of it would end up in
 *   another line: when the words around the change are in the new text (the line was moved, or the
 *   diff took a wrong one of several equal lines for the one that stayed), when others put more
 *   than a word into the line or left no word of it, and when several lines were replaced. A line
 *   that is there twice is better than a part of it in another line.
 * - Text for a line that others deleted, and text before a new line of others, ends with a line
 *   break. Nothing of others gets into a new word (`withoutChance`).
 *
 * Known limits, as nothing tells who typed what `target` has: the same edit of two people in the
 * same place counts once. That is right for a line in a list, but when both add an "I" to the tally
 * "III", it becomes "IIII". And a short insert that is a part of the other one's by chance is not
 * there on its own: "e" here and "hello" there become "hello". Two inserts in the same place that
 * only have a part in common both stay as a whole: "one two" and "one three" become
 * "one two one three". And a line that I cut can be lost when the server got only that, and I pasted
 * it one place away: that looks like others had deleted the line next to it.
 */
export function rebaseChanges(
  synced: string,
  unsynced: readonly TextChange[],
  target: string,
): TextChange[] {
  if (unsynced.length === 0) return []
  const done = onTop(synced, applyChanges(synced, unsynced), target)
  if (done) return done
  const {
    base,
    mine: missing,
    others: changed,
  } = withoutKnown(synced, inBase(unsynced), inBase(diffForMerge(synced, target)))
  const mine = withoutChance(base, missing, changed)
  const words = replacedByBoth(base, mine, changed)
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

  const typedLines = unsynced.flatMap(({ insert }) => insert.split('\n')).filter(Boolean)
  const isTypedAgain = (range: Range, within: Range) =>
    wordsAround(base, range, within).some((words) =>
      typedLines.some((line) => hasInOrder(line, words)),
    )

  const lineOf = ({ from, to }: Range) => ({
    from: from > 0 ? base.lastIndexOf('\n', from - 1) + 1 : 0,
    to: base.indexOf('\n', to) + 1 || base.length,
  })
  const contains = (outer: Range, inner: Range) => inner.from >= outer.from && inner.to <= outer.to
  /** Whether `change` removes all of `line`, or all but the line break when it replaces several. */
  const isWhole = (change: TextChange, line: Range) => {
    if (base[line.to - 1] !== '\n' || !base.slice(line.from, line.to).trim()) return false
    const isReplaced = !!change.insert && base.slice(change.from, change.to).includes('\n')
    return contains(change, isReplaced ? { from: line.from, to: line.to - 1 } : line)
  }
  /** Whether `put` stands in front of a line, in this line, that `change` removes. */
  const isInFront = (change: TextChange, { from, to, insert }: TextChange) =>
    from === to &&
    from === change.from &&
    !insert.endsWith('\n') &&
    (from === 0 || base[from - 1] === '\n') &&
    isWhole(change, lineOf({ from, to }))
  /**
   * Whether `change` removes the whole `line` of `others[index]`, and others wrote something there
   * that is more than a changed word: more words, or a line without a word of the old one. When
   * `change` puts something in place of several lines, any text of others is.
   */
  const isRewritten = (change: TextChange, line: Range, index: number) => {
    if (!isWhole(change, line)) return false
    let at = index
    while (at > 0 && others[at - 1]!.from >= line.from) at--
    let version = ''
    let position = line.from
    let hasText = false
    let hasWords = false
    for (; at < others.length && others[at]!.from < line.to; at++) {
      const { from, to, insert } = others[at]!
      if (isNewLine(base, others[at]!)) continue
      hasText ||= insert.trim() !== ''
      hasWords ||= insert !== '' && !isFragment(insert)
      version += base.slice(position, from) + insert
      position = to
    }
    version += base.slice(position, line.to)
    if (!hasText) return false
    if (change.insert || hasWords) return true
    const now = new Set(version.match(WORDS))
    return !base
      .slice(line.from, line.to)
      .match(WORDS)
      ?.some((word) => now.has(word))
  }

  /** Whether `other` removes whole lines, with the line break of the one that has `at`. */
  const removesLineAt = (at: number, other: TextChange | undefined) =>
    !!other &&
    !other.insert &&
    other.from <= at &&
    at < other.to &&
    base[other.to - 1] === '\n' &&
    (other.from === 0 || base[other.from - 1] === '\n')

  let first = 0
  const changes = withWhole(base, mine, words)
  for (const [index, change] of changes.entries()) {
    // the first one that is not entirely before: only an insert right there is not when this is
    // one, or when it is a part of a removed line
    for (; first < others.length; first++) {
      const { from, to } = others[first]!
      if (to > change.from || (from === change.from && change.from === change.to)) break
      if (isInFront(change, others[first]!)) break
    }
    let i = first
    const other = others[i]
    const isSamePlace =
      change.from === change.to && other?.from === change.from && other.to === change.from
    const isBehind =
      isSamePlace &&
      // words in front of a line stay there, behind a new line of others
      ((isNewLine(base, other) && !change.insert.includes('\n')) ||
        goesFirst(base, change.from, change.insert, other.insert))
    const at = Math.min(change.from, other?.from ?? change.from) + shifts[isBehind ? i + 1 : i]!

    const versions = words.some(({ from, to }) => from >= change.from && to <= change.to)
    let insert = change.insert
    /** What is left of the removed text in `target`, and what keeps the versions around it apart. */
    const removed: { at: number; length: number; insert: string }[] = []
    /** The version that the next one comes to stand behind. */
    let version = { text: change.insert, mine: true }
    let position = change.from
    /** The end of the last removed line that stays, as others changed it. */
    let kept = 0
    for (; i < others.length && others[i]!.from < change.to; i++) {
      const other = others[i]!
      if (other.from < kept) {
        // it can take the line break with it: then the next line belongs to the kept one
        if (other.to >= kept) kept = Math.min(change.to, lineOf(other).to)
        position = Math.max(kept, other.to)
        continue
      }
      const line = lineOf(other)
      const isLineGone = !change.insert && isWhole(change, line)
      const enclosed =
        !change.insert && (isLineGone || other.from > change.from) && other.to < change.to
      const at = position + shifts[i]!
      const isNew = isNewLine(base, other)
      if (
        contains(change, other) &&
        !isNew &&
        (isTypedAgain(other, change) || isRewritten(change, line, i))
      ) {
        const start = Math.max(position, line.from)
        if (insert && version.mine && !insert.endsWith('\n')) insert += '\n'
        if (start > position) removed.push({ at, length: start - position, insert: '' })
        kept = Math.min(change.to, line.to)
        position = kept
        version = { text: '\n', mine: false }
        continue
      }
      if (enclosed && isFragment(other.insert)) {
        const length = other.from - position + other.insert.length
        removed.push({ at, length, insert: '' })
      } else {
        const between = versions ? separator(version.text, other.insert) : ''
        if (version.mine)
          insert +=
            between ||
            (isNew && insert && !insert.endsWith('\n')
              ? '\n'
              : other.from > change.from &&
                  !ENDS_WITH_WORD.test(base.slice(Math.max(other.from - 2, 0), other.from)) &&
                  ENDS_WITH_WORD.test(insert) &&
                  STARTS_WITH_WORD.test(other.insert)
                ? ' '
                : '')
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

    // text for a line that others removed does not run into the next line, nor into a new one
    const following = others[i]
    if (insert && !insert.endsWith('\n')) {
      const next = changes[index + 1]
      const isLast = !next || base.slice(change.to, next.from).includes('\n')
      const isRemoved =
        removesLineAt(change.to, others[i - 1]) || removesLineAt(change.to, following)
      const isNewNext =
        change.from < change.to && following?.from === change.to && isNewLine(base, following)
      if ((isLast && isRemoved) || isNewNext) insert += '\n'
    }
    const length = removed[0]?.at === at ? removed.shift()!.length : 0
    if (length > 0 || insert) push(at, length, insert)
    for (const rest of removed) push(rest.at, rest.length, rest.insert)
  }
  return result
}
