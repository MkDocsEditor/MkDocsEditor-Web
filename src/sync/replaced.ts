import type { TextChange } from './session'
import { isInWord } from './words'

/**
 * Text of the server that is replaced, by a change with the characters `before` and `after` around it
 * in my text.
 */
export interface Replaced {
  at: number
  length: number
  insert: string
  before: string | undefined
  after: string | undefined
}

const separatorFor = (neighbour: string | undefined) =>
  neighbour === undefined || neighbour === '\n' ? '\n' : ' '

/** The character that comes behind `replaced[index]`. */
function characterBehind(
  replaced: readonly Replaced[],
  index: number,
  target: string,
): string | undefined {
  let position = replaced[index]!.at + replaced[index]!.length
  for (let i = index + 1; i < replaced.length; i++) {
    const { at, length, insert } = replaced[i]!
    if (at > position) break
    if (insert) return insert[0]
    position += length
  }
  return target[position]
}

/**
 * The changes of `target` for `replaced`. They keep words apart that are next to each other now, but in
 * the text of neither side: two people typed in the same place, or one typed where the other one
 * removed something. A line break where one was in my text (both typed into the same blank line), else
 * a space. Text of one side alone always has the neighbours it has there, so it stays as it is. And
 * what starts a line on both sides still does, also a mark like that of a list, behind a removed blank
 * line.
 */
export function changesApart(replaced: readonly Replaced[], target: string): TextChange[] {
  const changes: TextChange[] = []
  let shift = 0
  let position = 0
  let last: string | undefined
  for (const [index, { at, length, insert: text, before, after }] of replaced.entries()) {
    if (at > position) last = target[at - 1]
    position = at + length
    let insert = text
    const next = characterBehind(replaced, index, target)
    // the text around the replaced one can go on with a word in it: then they are parts of the same word
    const isBegun = isInWord(target[at])
    const goesOn = isInWord(target[position - 1])
    if (!insert) {
      const isOneWord = (isInWord(before) && isInWord(after)) || (isBegun && goesOn)
      // it starts a line in the texts of both sides
      const startsLine = before === '\n' && target[position - 1] === '\n'
      const isLineEnd = (character: string | undefined) =>
        character === undefined || character === '\n'
      if (startsLine && !isLineEnd(last) && !isLineEnd(next)) insert = '\n'
      else if (isInWord(last) && isInWord(next) && !isOneWord) {
        insert = target.slice(at, position).includes('\n') ? '\n' : ' '
      }
    } else {
      if (isInWord(insert.at(-1)) && isInWord(next) && !isInWord(after) && !goesOn) {
        insert += separatorFor(after)
      }
      if (isInWord(last) && isInWord(insert[0]) && !isInWord(before) && !isBegun) {
        insert = separatorFor(before) + insert
      }
    }
    if (insert) last = insert.at(-1)
    changes.push({ from: at + shift, to: at + shift + length, insert })
    shift += insert.length - length
  }
  return changes
}
