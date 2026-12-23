/** Letters and digits; everything else separates words. */
export const WORDS = /[\p{L}\p{Nd}\p{M}]+/gu

export const STARTING_WORD = /^[\p{L}\p{Nd}\p{M}]*/u
export const STARTS_WITH_WORD = /^[\p{L}\p{Nd}\p{M}]/u
export const ENDS_WITH_WORD = /[\p{L}\p{Nd}\p{M}]$/u

const WORD_CHARACTER = /^[\p{L}\p{Nd}\p{M}]$/u

/** Whether this one UTF-16 unit is a letter or a digit; a half of a surrogate pair is none. */
export const isInWord = (character: string | undefined) =>
  character !== undefined && WORD_CHARACTER.test(character)

/** Where the letters and digits at the end of `text` start. */
export function endingWord(text: string): number {
  let at = text.length
  while (at > 0) {
    // both halves of a surrogate pair
    const before = /[\udc00-\udfff]/.test(text[at - 1]!) && at > 1 ? at - 2 : at - 1
    if (!WORD_CHARACTER.test(text.slice(before, at))) break
    at = before
  }
  return at
}

/** The words of `text`, and each other character on its own. */
export const tokensOf = (text: string): string[] =>
  text.match(/[\p{L}\p{Nd}\p{M}]+|[^\p{L}\p{Nd}\p{M}]/gu) ?? []

/** How often each of `parts` is there. */
export function countsOf(parts: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const part of parts) counts.set(part, (counts.get(part) ?? 0) + 1)
  return counts
}
