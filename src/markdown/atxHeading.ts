import { trimEndOf, trimStartOf } from '@/trim'

/** A heading like `## Text ##`. */
export interface AtxHeading {
  level: number
  /** Without the closing `#`s; undefined when the line ends right after the opening ones. */
  text: string | undefined
}

/**
 * Reads a line as an ATX heading. `blank` holds the characters that count as space around the
 * text: Python-Markdown takes any whitespace, the backend only spaces and tabs.
 */
export function atxHeading(line: string, blank = ' \t'): AtxHeading | undefined {
  const opening = /^ {0,3}(#{1,6})/.exec(line)
  if (!opening) return undefined
  const level = opening[1]!.length
  const after = line.slice(opening[0].length)
  if (after === '') return { level, text: undefined }
  if (!blank.includes(after[0]!)) return undefined
  let text = trimEndOf(trimStartOf(after, blank), blank)
  // `Text ##` loses its end, `C#` and a heading of nothing but `##` keep it
  const open = trimEndOf(text, '#')
  if (open !== text && open !== '' && blank.includes(open.at(-1)!)) text = trimEndOf(open, blank)
  return /[\r\u2028\u2029]/.test(text) ? undefined : { level, text }
}
