import { describe, expect, it } from 'vitest'

import { rebaseChanges } from './rebase'
import { applyChanges, diffText } from './session'

/** `local`, with its edits since `base`, comes onto `target`. */
const rebased = (base: string, local: string, target: string) =>
  applyChanges(target, rebaseChanges(base, diffText(base, local), target))

/** Numbers from 0 up to `limit`, the same ones for the same seed. */
function randomNumbers(seed: number): (limit: number) => number {
  let state = seed + 1
  return (limit) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x6d2b79f5
    const mixed = Math.imul(state ^ (state >>> 12), 0x297a2d39)
    return ((mixed ^ (mixed >>> 15)) >>> 0) % limit
  }
}

describe('an edit the server has already', () => {
  it.each([
    ['an insert', 'start\n', 'start\nLAST\n'],
    ['a deletion', 'eins\nzwei\ndrei\n', 'eins\ndrei\n'],
    ['a replacement', 'Apfel und Birne\n', 'Apfel und Kirsche\n'],
    ['several edits', 'eins\nzwei\ndrei\nvier\n', 'null\neins\nzwei!\nvier\n'],
    ['a repeated line', 'x\nx\nx\n', 'x\nx\nx\nx\n'],
    ['a first text', '', 'Hallo'],
    ['the whole text', 'Hallo', ''],
  ])('counts once: %s', (_, base, local) => {
    expect(rebaseChanges(base, diffText(base, local), local)).toEqual([])
  })

  it('counts once when the changes place the same lines differently', () => {
    const base = 'a\nb\nc\n'
    const target = 'a\nb\nX\nc\n'
    for (const change of [
      { from: 3, to: 3, insert: '\nX' },
      { from: 4, to: 4, insert: 'X\n' },
    ]) {
      expect(applyChanges(base, [change])).toBe(target)
      expect(rebaseChanges(base, [change], target)).toEqual([])
    }
    const shorter = 'a\nc\n'
    for (const change of [
      { from: 1, to: 3, insert: '' },
      { from: 2, to: 4, insert: '' },
      // some of the text it removes comes back
      { from: 0, to: 4, insert: 'a\n' },
      { from: 2, to: 6, insert: 'c\n' },
    ]) {
      expect(applyChanges(base, [change])).toBe(shorter)
      expect(rebaseChanges(base, [change], shorter)).toEqual([])
    }
  })

  it('counts once among edits of others, and the edits it does not have come in', () => {
    const base = 'eins\nzwei\ndrei\nvier\nfuenf\n'
    const local = 'eins\nVORN\nzwei\ndrei\nHIER\nvier\nfuenf\nENDE\n'
    const target = 'KOPF\neins\nzwei\ndrei\nHIER\nvier\nfuenf neu\n'
    expect(rebased(base, local, target)).toBe(
      'KOPF\neins\nVORN\nzwei\ndrei\nHIER\nvier\nfuenf neu\nENDE\n',
    )
  })

  it('is no obstacle for the place of an edit after it', () => {
    const lines = ['Der erste Satz.', 'Der zweite Satz.', 'Der dritte Satz.', 'Der letzte Satz.']
    const [first, second, third, last] = lines
    const page = (...parts: (string | undefined)[]) => `${parts.join('\n')}\n`
    expect(
      rebased(
        page(...lines),
        page(first, 'Vorn.', second, 'Hier.', third, 'Dahinter.', last),
        page('Kopf.', first, second, 'Hier.', third, `${last} Neu.`),
      ),
    ).toBe(page('Kopf.', first, 'Vorn.', second, 'Hier.', third, 'Dahinter.', `${last} Neu.`))
  })
})

describe('an edit the server does not have', () => {
  it('stays when someone else typed the same in another place', () => {
    const base = 'eins\nzwei\ndrei\n'
    expect(rebased(base, 'eins\nJa.\nzwei\ndrei\n', 'eins\nzwei\nJa.\ndrei\n')).toBe(
      'eins\nJa.\nzwei\nJa.\ndrei\n',
    )
  })

  it('stays when it only has a part of the same text', () => {
    const base = 'eins\nzwei\n'
    expect(rebased(base, 'eins\nJa. Nein.\nzwei\n', 'eins\nJa.\nzwei\n')).toContain('Ja. Nein.')
    expect(rebased(base, 'eins\nJa.\nzwei\n', 'eins\nNa ja. Ja.\nzwei\n')).toContain('Na ja. Ja.')
  })

  it('stays when the server has one of two equal ones', () => {
    const changes = [
      { from: 0, to: 0, insert: 'x' },
      { from: 2, to: 2, insert: 'x' },
    ]
    // both have the same effect on "xx"
    expect(applyChanges('xxx', rebaseChanges('xx', changes, 'xxx'))).toBe('xxxx')
  })

  it('is never lost, and what both typed in the same place is there once, in random texts', () => {
    for (let seed = 0; seed < 3000; seed++) {
      const random = randomNumbers(seed)
      const lines = Array.from(
        { length: 2 + random(8) },
        (_, i) => `Zeile ${i}, lang genug, um ihren Platz an ihr zu erkennen: ${i}.`,
      )
      const words = ['Ja.', 'Nein.', 'Ja. Ja.', 'Oder?']
      /** What someone typed after which line: nothing in most places. */
      const typed = () => lines.map(() => (random(3) === 0 ? words[random(words.length)]! : null))
      const anna = typed()
      const ben = typed()
      // some of Anna's edits got to the server
      anna.forEach((word, i) => {
        if (word && random(2) === 0) ben[i] = word
      })
      const page = (...by: (string | null)[][]) =>
        lines
          .flatMap((line, i) => [line, ...new Set(by.map((edits) => edits[i]!).filter(Boolean))])
          .map((line) => `${line}\n`)
          .join('')
      const result = rebased(page(), page(anna), page(ben))
      const sorted = (text: string) => {
        // two different ones in the same place may come in any order
        const parts: string[][] = []
        for (const line of text.split('\n')) {
          if (line.startsWith('Zeile')) parts.push([line])
          else parts.at(-1)!.push(line)
        }
        return parts.map(([line, ...rest]) => [line, ...rest.sort()])
      }
      expect(sorted(result), `seed ${seed}`).toEqual(sorted(page(anna, ben)))
    }
  })

  it('is never lost in random texts of few letters', () => {
    for (let seed = 0; seed < 20_000; seed++) {
      const random = randomNumbers(seed)
      const text = (length: number) => Array.from({ length }, () => 'ab\n'[random(3)]).join('')
      const base = text(random(10))
      const from = random(base.length + 1)
      const insert = text(1 + random(4))
      const local = base.slice(0, from) + insert + base.slice(from)
      const at = random(base.length + 1)
      const others = text(1 + random(4))
      const target = base.slice(0, at) + others + base.slice(at)
      const result = rebased(base, local, target)
      // one of them only counts when both made the same text
      const expected = local === target ? local.length : local.length + others.length
      expect(result.length, `seed ${seed}`).toBe(expected)
    }
  })
})
