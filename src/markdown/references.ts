import { isExternalUrl } from '@/services/linkPath'

/**
 * Finds the references of a Markdown text the way the backend does (`docs/references.md`
 * section 2): links, images, reference definitions and HTML `href`/`src` attributes, outside of
 * fenced code, inline code, HTML comments and front matter. External URLs and anchors are left
 * out. The client uses it for the open page, while it is being typed (and offline).
 */

type ReferenceKind = 'link' | 'image' | 'definition' | 'html'

export interface TextReference {
  kind: ReferenceKind
  /** As written, including `?query` and `#anchor`, without angle brackets. */
  destination: string
  /** Offsets of the destination in the text. */
  from: number
  to: number
  /** 1-based line of the destination. */
  line: number
}

function blank(text: string): string {
  return text.replace(/[^\n]/g, ' ')
}

/** Replaces the parts that hold no references with spaces (same length, same line breaks). */
export function maskNonReferences(text: string): string {
  let masked = text
  const front = /^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)(?:\r?\n|$)/.exec(masked)
  if (front) masked = blank(front[0]) + masked.slice(front[0].length)
  masked = masked.replace(/<!--[\s\S]*?(?:-->|$)/g, blank)

  // fenced code: ``` or ~~~ (at least three), also indented inside lists and admonitions
  const lines = masked.split('\n')
  let fence: { char: string; length: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const open = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence) {
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line)
      lines[i] = blank(line)
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) fence = null
    } else if (open) {
      fence = { char: open[1]![0]!, length: open[1]!.length }
      lines[i] = blank(line)
    }
  }
  masked = lines.join('\n')

  return maskCodeSpans(masked)
}

/** Inline code spans: a run of backticks up to the next run of the same length. */
function maskCodeSpans(text: string): string {
  const runs = [...text.matchAll(/`+/g)].map((m) => ({ from: m.index, length: m[0].length }))
  /** The runs of each length, the last one first, so the ones that are passed can be dropped. */
  const byLength = new Map<number, number[]>()
  for (let i = runs.length - 1; i >= 0; i--) {
    const same = byLength.get(runs[i]!.length)
    if (same) same.push(i)
    else byLength.set(runs[i]!.length, [i])
  }
  let result = ''
  let at = 0
  for (let i = 0; i < runs.length; i++) {
    const { from, length } = runs[i]!
    // a run without its like may still open a shorter span with its last backticks
    for (let n = length; n > 0; n--) {
      const same = byLength.get(n)
      while (same?.length && same.at(-1)! <= i) same.pop()
      const closing = same?.at(-1)
      if (closing === undefined) continue
      const start = from + length - n
      const end = runs[closing]!.from + n
      result += text.slice(at, start) + blank(text.slice(start, end))
      at = end
      i = closing
      break
    }
  }
  return result + text.slice(at)
}

/** The text of a link up to its destination: `[text [with brackets]](`. */
const LINK_TEXT = /\[(?:[^[\]\n]|\[[^[\]\n]*\])*\]\(\s*/y
const ANGLE_DESTINATION = /<[^<>\n]*>/y
/** A part of a destination without spaces; parentheses come in pairs. */
const DESTINATION_WORD = /(?:[^\s()\\]|\\.|\([^()\n]*\))+/y
const SPACES = /[ \t]+/y
/** The end of a link, with an optional title. */
const LINK_END = /\s*(?:(?<=\s)(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\))\s*)?\)/y

/** Where `pattern` (sticky) ends when it matches at `at`, or -1. */
function endOf(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at
  return pattern.test(text) ? pattern.lastIndex : -1
}

/**
 * The destination of the inline link or image whose text starts with the `[` at `open`. It may
 * have spaces in it (`[a](my page.md)`), but a title at its end is none of it.
 */
function inlineDestination(text: string, open: number): { raw: string; at: number } | undefined {
  const at = endOf(LINK_TEXT, text, open)
  if (at < 0) return undefined
  const angle = endOf(ANGLE_DESTINATION, text, at)
  if (angle >= 0 && endOf(LINK_END, text, angle) >= 0) return { raw: text.slice(at, angle), at }
  let end = endOf(DESTINATION_WORD, text, at)
  while (end >= 0 && endOf(LINK_END, text, end) < 0) {
    const spaces = endOf(SPACES, text, end)
    end = spaces < 0 ? -1 : endOf(DESTINATION_WORD, text, spaces)
  }
  return end < 0 ? undefined : { raw: text.slice(at, end), at }
}

const DEFINITION = /^ {0,3}\[(?!\^)([^\]\n]+)\]:[ \t]*(<[^<>\n]*>|\S+)/gm
const HTML =
  /<(?:a|img|source|video|audio)\b[^>]*?\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi

export function findReferences(text: string): TextReference[] {
  const masked = maskNonReferences(text)
  const refs: TextReference[] = []
  const lineStarts = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') lineStarts.push(i + 1)
  const lineOf = (pos: number) => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid]! <= pos) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
  const add = (kind: ReferenceKind, raw: string, at: number) => {
    let destination = raw
    let from = at
    if (destination.startsWith('<') && destination.endsWith('>')) {
      destination = destination.slice(1, -1)
      from++
    }
    if (destination === '' || destination.startsWith('#') || isExternalUrl(destination)) return
    refs.push({ kind, destination, from, to: from + destination.length, line: lineOf(from) })
  }

  // every bracket, also inside a link text: `[![logo](a.png)](b.md)` has two references
  for (let open = masked.indexOf('['); open >= 0; open = masked.indexOf('[', open + 1)) {
    const found = inlineDestination(masked, open)
    if (found) add(masked[open - 1] === '!' ? 'image' : 'link', found.raw, found.at)
  }
  for (const m of masked.matchAll(DEFINITION)) {
    const raw = m[2]!
    add('definition', raw, m.index + m[0].length - raw.length)
  }
  for (const m of masked.matchAll(HTML)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? ''
    const quote = m[1] !== undefined || m[2] !== undefined ? 1 : 0
    add('html', raw, m.index + m[0].length - raw.length - quote)
  }
  refs.sort((a, b) => a.from - b.from)
  // the same destination found twice at one place (nested scan) counts once
  return refs.filter((r, i) => i === 0 || r.from !== refs[i - 1]!.from)
}
