import { describe, expect, it } from 'vitest'

import { rebaseChanges } from './rebase'
import { applyChanges, diffForMerge } from './session'

/** `local`, with its edits since `base`, comes onto `target`. */
const rebased = (base: string, local: string, target: string) =>
  applyChanges(target, rebaseChanges(base, diffForMerge(base, local), target))

/** All characters of `part` are in `text`, in the same order. */
function contains(text: string, part: string): boolean {
  let i = 0
  for (const character of text) if (character === part[i]) i++
  return i === part.length
}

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
    ['a word with letters outside of the BMP', 'a 𝒳𝒴 b', 'a 𝒳𝒵 b'],
    ['a repeated line', 'x\nx\nx\n', 'x\nx\nx\nx\n'],
    ['a first text', '', 'Hallo'],
    ['the whole text', 'Hallo', ''],
  ])('counts once: %s', (_, base, local) => {
    expect(rebaseChanges(base, diffForMerge(base, local), local)).toEqual([])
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
      const lines = Array.from({ length: 2 + random(8) }, (_, i) => `Zeile ${i} mit Text ${i}.`)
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
      expect(contains(result, local), `seed ${seed}: ${result}`).toBe(true)
      expect(contains(result, target), `seed ${seed}: ${result}`).toBe(true)
    }
  })
})

describe('where an edit goes when others changed the text around it', () => {
  /** A page of short lines, where `edits` replaces, by its number, a line by other lines. */
  const page = (count: number, edits: Record<number, string[]>) =>
    Array.from({ length: count }, (_, i) => edits[i] ?? [`Zeile ${i} mit Text ${i}.`])
      .flat()
      .map((line) => `${line}\n`)
      .join('')

  // all around line 3 is new, or gone
  const others: Record<number, string[]>[] = [
    { 2: ['Alles neu davor.'], 4: ['Alles neu danach.'] },
    { 2: [], 4: [] },
    { 0: [], 1: [], 2: [], 4: ['Ganz anders.'], 5: [] },
    { 2: ['Davor.', 'Zeile 2 mit Text 2.', 'Danach.'], 4: ['Davor.', 'Zeile 4 mit Text 4.'] },
  ]
  it.each([
    ['an insert', ['Zeile 3 mit viel Text 3.']],
    ['a new line', ['Zeile 3 mit Text 3.', 'Eine neue Zeile.']],
    ['a deletion in the line', ['Zeile 3.']],
    ['a deleted line', []],
    ['a replacement', ['Zeile 3 ohne Text 3.']],
    ['another line', ['Etwas anderes.']],
  ])('%s', (_, line) => {
    for (const other of others) {
      expect(rebased(page(7, {}), page(7, { 3: line }), page(7, other))).toBe(
        page(7, { ...other, 3: line }),
      )
    }
  })

  it('is exact on random pages where each line is of one person', () => {
    for (let seed = 0; seed < 5000; seed++) {
      const random = randomNumbers(seed)
      const count = 3 + random(8)
      const mine: Record<number, string[]> = {}
      const theirs: Record<number, string[]> = {}
      for (let i = 0; i < count; i++) {
        const line = `Zeile ${i} mit Text ${i}.`
        const edits = [
          [line, `Neu ${random(100)}.`],
          [line.replace('mit', 'ohne')],
          [line.replace(' mit', '')],
          [`${line} Mehr ${random(100)}.`],
        ]
        // never next to each other: such edits are one for a diff
        const by = [mine, theirs][i % 2]!
        if (random(4) > 0) by[i] = edits[random(edits.length)]!
      }
      expect(rebased(page(count, {}), page(count, mine), page(count, theirs)), `seed ${seed}`).toBe(
        page(count, { ...mine, ...theirs }),
      )
    }
  })
})

describe('text that both changed', () => {
  // the same cases as in the Android app: base, local, target, result; "~" is a line break
  it.each(
    `
Ich mag Birne. | Ich mag Kirsche. | Ich mag Banane. | Ich mag Kirsche Banane.
Treffen um 10 Uhr | Treffen um 11 Uhr | Treffen um 12 Uhr | Treffen um 11 12 Uhr
Treffen um zehn Uhr | Treffen um elf Uhr | Treffen um zwölf Uhr | Treffen um elf zwölf Uhr
Rot und Blau | Rot und Grün | Rot und Gelb | Rot und Grün Gelb
eins zwei drei | eins ZWEI DREI | eins two drei | eins ZWEI DREI two
Rot und Blau | Rot und Grün~neu | Rot und Gelb | Rot und Grün~neu~Gelb
a b | a x b | a y b | a x y b
aa 2026 bb | AA 2026 BB | aa 2027 bb | AA 2027 BB
Ich mag Birne. | Ich mag Kirsche. | Ich mag Kirsche. | Ich mag Kirsche.
Der hausbau dauert | Der Hausbau dauert | Der hausbaus dauert | Der Hausbaus dauert
ein Hauzbaj hier | ein Mauzbaj hier | ein Hauzbau hier | ein Mauzbau hier
ein Birne hier | ein Kirsche hier | ein Banane hier | ein Kirsche Banane hier
Jahr 2026 war | Jahr 2016 war | Jahr 2027 war | Jahr 2016 2027 war
Jahr 2026 war | Jahr 1026 war | Jahr 2027 war | Jahr 1027 war
foo_alt_bar | foo_neu_bar | foo_new_bar | foo_neu new_bar
Ende. Danach | Ende! Danach | Ende? Danach | Ende!? Danach
Kostet 10 Euro. | Kostet 15 Euro. | Kostet 20 Euro. | Kostet 15 20 Euro.
Ich mag Birne. | Ich mag Kirsche. | Ich mag Kirne. | Ich mag Kirsche.
Ich mag Birnen. | Ich mag Birne. | Ich mag Bananen. | Ich mag Banane.
Ich mag Birne. | Ich mag. | Ich mag Banane. | Ich mag.
abcdef | aXf | abcZ Zdef | aXZ Zf
abcdef | aXf | abcZdef | aXZf
eins zwei drei vier | eins drei vier | eins X vier | eins X vier
bb ab | aabb | aa  abbb | aa  aaabb b
baa | aaaa | bbb bba | aaaa bbb bba
abcdef | aX | abf | aX abf
a b c | a c | X b c | X c
Ich mag Birne. | Ich mag Kirsche. | Ich mag . | Ich mag Kirsche.
zwei und drei | ALLES | two und three | ALLES two three
zwei und drei | two und three | ALLES | two three ALLES
zwei und drei und vier | ALLES | two und drei und four~five | ALLES two~four~five
zwei und drei | ALLES | ALLES und three | ALLES ALLES three
der Satz | mein Satz | neu der Satz | neu mein Satz
eins 😀 | eins 😁 | eins 😂 | eins 😁😂
`
      .trim()
      .split('\n')
      .map((line) => line.split('|').map((text) => text.trim().split('~').join('\n'))),
  )('%s, %s, %s: %s', (base, local, target, result) => {
    expect(rebased(base!, local!, target!)).toBe(result)
  })

  // found with random texts: each one tells the rules from a slightly different version of them
  it.each([
    ['b.', '7 .', '7', '7 7'],
    ['-a', 'b', '-\n7', 'b\n7'],
    ['.Rot\n 12', '7', '.\n𝒳', '7 𝒳'],
    ['b.-', '𝒳', '.b-', '𝒳 b'],
    ['12a', '112a7', '', '112a7'],
    ['bb', '', 'ab', 'a'],
    ['12-', '-12a-', '7', '-a7'],
    ['.Rot', '.7', '.𝒳Rota', '.7 𝒳Rota'],
    ['a-', '', 'a7', '7'],
    ['eins zwei drei vier', 'drei vier', 'eins X vier', 'X vier'],
  ])('%j, %j, %j: %j', (base, local, target, result) => {
    expect(rebased(base, local, target)).toBe(result)
  })

  it('keeps an insert of a word or less only outside of a deletion', () => {
    const base = 'erste Zeile\nzwete Zeile\ndritte Zeile\n'
    const local = 'erste Zeile\ndritte Zeile\n'
    expect(rebased(base, local, 'erste Zeile\nzweite Zeile\ndritte Zeile\n')).toBe(local)
    expect(rebased(base, local, 'erste Zeile\nzwete und eine halbe Zeile\ndritte Zeile\n')).toBe(
      'erste Zeile\nund eine halbe dritte Zeile\n',
    )
  })

  it('never loses what someone typed, in random overlapping edits', () => {
    for (let seed = 0; seed < 3000; seed++) {
      const random = randomNumbers(seed)
      const word = () => Array.from({ length: 2 + random(5) }, () => 'aeinrst'[random(7)]).join('')
      const base = Array.from({ length: 5 + random(40) }, () => word() + ' .\n'[random(3)]).join('')
      const edit = (inserts: string[]) =>
        inserts.reduce((text, insert) => {
          const from = random(text.length + 1)
          return text.slice(0, from) + insert + text.slice(from + random(40))
        }, base)
      const mine = ['<M1>', '<M2>', '<M3>']
      const theirs = ['[T1 T1]', '[T2 T2]', '[T3 T3]']
      const local = edit(mine)
      const target = edit(theirs)
      const result = rebased(base, local, target)
      // a later one may have gone over an earlier one of the same person
      const typed = [
        ...mine.filter((insert) => local.includes(insert)),
        ...theirs.filter((insert) => target.includes(insert)),
      ]
      expect(
        typed.filter((insert) => !result.includes(insert)),
        `seed ${seed}`,
      ).toEqual([])
    }
  })
})

describe('on a huge page', () => {
  it('takes a long text without a space right before a word', () => {
    const long = `${'aB3'.repeat(100_000)}-`
    expect(rebased('x Birne y', `x ${long}Birne y`, 'x Kirne y')).toBe(`x ${long}Kirne y`)
  })

  const page = (word: string) =>
    Array.from({ length: 4000 }, (_, i) => `${i} ${word} ${(i * 7919) % 10007}\n`).join('')

  it('keeps an edit of others in its line among changes of all lines', () => {
    const base = page('Zeile')
    const target = base.replace('2000 Zeile', '2000 (von Ben) Zeile')
    expect(rebased(base, page('Text'), target)).toBe(
      page('Text').replace('2000 Text', '2000 (von Ben) Text'),
    )
  })
})
