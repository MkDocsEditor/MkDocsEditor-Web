/**
 * Takes characters off the ends of a text. The obvious `text.replace(/\/+$/, '')` tries again at
 * every slash of a long run that is not at the end, so its time grows with the square of the run.
 */

/** The text without the characters of `chars` at its end. */
export function trimEndOf(text: string, chars: string): string {
  let end = text.length
  while (end > 0 && chars.includes(text[end - 1]!)) end--
  return text.slice(0, end)
}

/** The text without the characters of `chars` at its start. */
export function trimStartOf(text: string, chars: string): string {
  let start = 0
  while (start < text.length && chars.includes(text[start]!)) start++
  return text.slice(start)
}
