import type { DocumentModel, ResourceModel, SectionModel } from '@/api'
import { headingsOf } from '@/markdown/headings'
import type { Heading } from '@/markdown/headings'
import { ancestorsOf, normalize } from '@/services/treeIndex'
import type { TreeIndex } from '@/services/treeIndex'

/** Shorter terms would match nearly everything. */
export const MIN_SEARCH_LENGTH = 2

const CHARS_BEFORE_MATCH = 20
const CHARS_AFTER_MATCH = 70
/** Pages show this many of their matching lines. */
const EXCERPT_LIMIT = 2
/** More than anybody reads, and rendering all of them would freeze a phone. */
const RESULT_LIMIT = 50

/** List, quote and heading markers, which say nothing about the content. */
const LINE_MARKER = /^\s*(#{1,6}\s+|[-*+]\s+|>\s*|\d+\.\s+)?/

/** Start (inclusive) and end (exclusive) of a match. */
export type MatchRange = [number, number]

/** A line of a page around the first match in it. */
export interface Excerpt {
  text: string
  /** Where `text` starts in the page, for its syntax highlighting. */
  offset: number
  /** The matches, as indices of `text`. */
  matches: MatchRange[]
  /** The heading this line is below. */
  heading: string | null
  /** The line goes on before `text`. */
  truncatedStart: boolean
  /** The line goes on after `text`. */
  truncatedEnd: boolean
}

export interface SearchResult {
  item: DocumentModel | SectionModel | ResourceModel
  /** The name to show: the name of a page as MkDocs shows it, else the name of the item. */
  title: string
  /** Names of the folders it is in, without the root. */
  path: string[]
  /** Matches in the text of a page, which can be more than the excerpts show. */
  matchCount: number
  excerpts: Excerpt[]
}

/** At least one word must be long enough: "a b" would match nearly everything. */
export function isSearchable(term: string): boolean {
  return wordsOf(term).some((word) => word.length >= MIN_SEARCH_LENGTH)
}

/**
 * `text` without case and accents, for comparing. `starts` and `ends` give for every character of
 * `folded` the characters of `text` it came from, so a match can be marked in the original.
 */
function fold(text: string): { folded: string; starts: number[]; ends: number[] } {
  let folded = ''
  const starts: number[] = []
  const ends: number[] = []
  let position = 0
  for (const character of text) {
    const end = position + character.length
    const plain = normalize(character)
    // a separate accent belongs to the letter before it
    if (plain === '' && ends.length > 0) ends[ends.length - 1] = end
    for (let i = 0; i < plain.length; i++) {
      starts.push(position)
      ends.push(end)
    }
    folded += plain
    position = end
  }
  return { folded, starts, ends }
}

/** The words of a search term, each of which has to be found. */
function wordsOf(term: string): string[] {
  return normalize(term).split(/\s+/).filter(Boolean)
}

/** Every place of any word in `text`, as ranges of the original, overlaps included. */
function occurrences(text: string, words: string[]): MatchRange[] {
  const { folded, starts, ends } = fold(text)
  const ranges: MatchRange[] = []
  for (const word of words) {
    let from = folded.indexOf(word)
    while (from !== -1) {
      ranges.push([starts[from]!, ends[from + word.length - 1]!])
      from = folded.indexOf(word, from + word.length)
    }
  }
  return ranges
}

function merged(ranges: MatchRange[]): MatchRange[] {
  const result: MatchRange[] = []
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = result.at(-1)
    if (last && from <= last[1]) last[1] = Math.max(last[1], to)
    else result.push([from, to])
  }
  return result
}

/** All places of the words of `term` in `text`, ignoring case and accents, in text order. */
export function findMatches(text: string, term: string): MatchRange[] {
  return merged(occurrences(text, wordsOf(term)))
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function excerptOf(
  line: string,
  lineStart: number,
  matches: MatchRange[],
  heading: string | null,
  /** The match the excerpt is around, the first one if not given. */
  anchor: MatchRange = matches[0]!,
): Excerpt {
  const contentStart = LINE_MARKER.exec(line)?.[0].length ?? 0
  const contentEnd = line.trimEnd().length
  const [firstStart, firstEnd] = anchor

  let start = Math.max(firstStart - CHARS_BEFORE_MATCH, Math.min(contentStart, firstStart))
  let end = Math.max(Math.min(firstEnd + CHARS_AFTER_MATCH, contentEnd), firstEnd)
  // never cut an emoji in half
  if (start > 0 && isLowSurrogate(line.charCodeAt(start))) start--
  if (end < line.length && isHighSurrogate(line.charCodeAt(end - 1))) end++

  return {
    text: line.slice(start, end),
    offset: lineStart + start,
    matches: matches
      .filter(([from, to]) => from >= start && to <= end)
      .map(([from, to]): MatchRange => [from - start, to - start]),
    heading,
    truncatedStart: start > contentStart,
    truncatedEnd: end < contentEnd,
  }
}

function countIn(normalized: string, word: string): number {
  let count = 0
  let from = normalized.indexOf(word)
  while (from !== -1) {
    count++
    from = normalized.indexOf(word, from + word.length)
  }
  return count
}

/** How often the words of `term` are in `text`, which can be more than the excerpts show. */
export function countMatches(text: string, term: string): number {
  const normalized = normalize(text)
  return wordsOf(term).reduce((sum, word) => sum + countIn(normalized, word), 0)
}

/** How well a line matches: the higher, the better. */
interface LineRank {
  /** The words are in it next to each other, in the order of the term, with one space between. */
  phrase: boolean
  /** How many different words of the term are in it. */
  words: number
}

function isBetter(a: LineRank, b: LineRank): boolean {
  return a.phrase !== b.phrase ? a.phrase : a.words > b.words
}

/**
 * The best lines of a page for the term, each with the nearest heading above it: lines with the
 * whole term as written, then lines with more of its words, then the earlier lines.
 */
export function findExcerpts(content: string, term: string, limit = EXCERPT_LIMIT): Excerpt[] {
  const words = wordsOf(term)
  if (words.length === 0 || limit <= 0) return []
  const distinct = [...new Set(words)]
  const phrase = words.join(' ')
  // the best lines so far, best first; an equal line later in the page comes after
  const best: { rank: LineRank; index: number; start: number; line: string }[] = []
  let lineStart = 0
  for (const [index, line] of content.split('\n').entries()) {
    const start = lineStart
    lineStart += line.length + 1
    const normalized = normalize(line)
    const found = distinct.filter((word) => normalized.includes(word)).length
    if (found === 0) continue
    const rank = { phrase: normalized.includes(phrase), words: found }
    if (best.length >= limit && !isBetter(rank, best.at(-1)!.rank)) continue
    const at = best.findIndex((other) => isBetter(rank, other.rank))
    best.splice(at === -1 ? best.length : at, 0, { rank, index, start, line })
    if (best.length > limit) best.pop()
  }
  if (best.length === 0) return []
  // only for the lines shown: finding the headings is the expensive part
  const headings: Heading[] = headingsOf(content)
  return best.map(({ rank, index, start, line }) => {
    const lineNumber = index + 1
    const onHeading = headings.some((heading) => heading.line === lineNumber)
    const above = onHeading ? undefined : headings.filter((h) => h.line < lineNumber).at(-1)
    const anchor = rank.phrase && words.length > 1 ? occurrences(line, [phrase])[0] : undefined
    return excerptOf(line, start, merged(occurrences(line, words)), above?.text ?? null, anchor)
  })
}

/** The best matches first: the name before the content, the whole name before a part of it. */
export function sortByRelevance(results: SearchResult[], searchTerm: string): SearchResult[] {
  const words = wordsOf(searchTerm)
  const whole = words.join(' ')
  const nameRank = (result: SearchResult): number => {
    const name = normalize(result.title)
    if (name === whole) return 0
    if (name.startsWith(whole)) return 1
    return words.every((word) => name.includes(word)) ? 2 : 3
  }
  return [...results].sort(
    (a, b) =>
      nameRank(a) - nameRank(b) ||
      b.matchCount - a.matchCount ||
      a.title.toLowerCase().localeCompare(b.title.toLowerCase(), 'en'),
  )
}

export interface SearchOptions {
  /** The name of a page as MkDocs shows it (see `pageTitle`), searched besides its file name. */
  title?: (id: string) => string | undefined
  /** More words of a page that count like its name: its description and tags. */
  keywords?: (id: string) => string | undefined
  /** Pages whose text is left out (front matter `search: exclude: true`); their names count. */
  textExcluded?: (id: string) => boolean
}

/**
 * Searches the names of all items and the text of all stored pages. An item matches when every
 * word of the term is found; for a page, each word can be in its name, title, description, tags
 * or text.
 *
 * @returns the best results, and how many there are in total
 */
export function searchWiki(
  index: TreeIndex,
  pageText: (id: string) => string | undefined,
  searchTerm: string,
  options: SearchOptions = {},
): { results: SearchResult[]; total: number } {
  const term = searchTerm.trim()
  if (!isSearchable(term)) return { results: [], total: 0 }
  const words = wordsOf(term)
  const found: SearchResult[] = []
  for (const item of index.items.values()) {
    if (!index.parents.has(item.id)) continue // the root itself
    const isPage = item.type === 'document'
    const title = (isPage && options.title?.(item.id)) || item.name
    const text =
      isPage && !options.textExcluded?.(item.id) ? normalize(pageText(item.id) ?? '') : ''
    const keywords = isPage ? normalize(options.keywords?.(item.id) ?? '') : ''
    const searched = `${normalize(item.name)}\n${normalize(title)}\n${keywords}\n${text}`
    if (!words.every((word) => searched.includes(word))) continue
    found.push({
      item,
      title,
      path: [],
      matchCount: words.reduce((sum, word) => sum + countIn(text, word), 0),
      excerpts: [],
    })
  }
  const results = sortByRelevance(found, term)
    .slice(0, RESULT_LIMIT)
    .map((result) => ({
      ...result,
      path: ancestorsOf(index, result.item.id)
        .slice(1)
        .map((section) => section.name),
      excerpts: result.matchCount > 0 ? findExcerpts(pageText(result.item.id) ?? '', term) : [],
    }))
  return { results, total: found.length }
}
