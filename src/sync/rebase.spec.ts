import { afterEach, describe, expect, it, vi } from 'vitest'

import { onTop } from './onTop'
import { rebaseChanges } from './rebase'
import cases from './rebaseCases.json'
import { applyChanges, diffForMerge } from './session'

/** `local`, with its edits since `base`, comes onto `target`. */
const rebased = (base: string, local: string, target: string) =>
  applyChanges(target, rebaseChanges(base, diffForMerge(base, local), target))

/** All characters of `part` are in `text`, in the same order. */
function contains(text: string, part: string): boolean {
  const wanted = [...part]
  let i = 0
  for (const character of text) if (character === wanted[i]) i++
  return i === wanted.length
}

/** `lines` with `added` at `at`, in place of `count` of them. */
const put = (lines: string[], at: number, count: number, ...added: string[]) => [
  ...lines.slice(0, at),
  ...added,
  ...lines.slice(at + count),
]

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

  it('counts once in all short texts, wherever a diff places it', () => {
    const texts = (length: number): string[] =>
      length === 0 ? [''] : texts(length - 1).flatMap((text) => [`${text}a`, `${text}\n`])
    const short = [0, 1, 2, 3].flatMap(texts)
    let count = 0
    for (const base of [...short, ...texts(4), ...texts(5)]) {
      for (let from = 0; from <= base.length; from++) {
        // only inserted, or only removed
        const changes = [
          ...short.map((insert) => ({ from, to: from, insert })),
          ...Array.from({ length: base.length - from }, (_, i) => ({
            from,
            to: from + i + 1,
            insert: '',
          })),
        ]
        for (const change of changes) {
          const target = applyChanges(base, [change])
          // a removed text with an equal line in it can be two changes for the diff
          if (diffForMerge(base, target).length !== 1) continue
          expect(rebaseChanges(base, [change], target), `${base}, ${target}`).toEqual([])
          count++
        }
      }
    }
    expect(count).toBeGreaterThan(5000)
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
        // one is a part of the other one, so only the longer one stays
        if (word === 'Ja. Ja.' && ben[i] === 'Ja.') ben[i] = null
        if (word === 'Ja.' && ben[i] === 'Ja. Ja.') anna[i] = null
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
        return parts.map(([line, ...rest]) => [line, ...[...rest].sort()])
      }
      expect(sorted(result), `seed ${seed}`).toEqual(sorted(page(anna, ben)))
    }
  })

  it('is never lost with several inserts of each person, also next to halves of emojis', () => {
    // some share their first half, some the second one
    const kept = ['a', '😀', '😁', '\n', '🐀', '🠀', 'b']
    const typed = ['x', 'y', '😂', '😃', '🐂', '🠂']
    for (let seed = 0; seed < 20_000; seed++) {
      const random = randomNumbers(seed)
      const base = kept.slice(random(4), 4 + random(4))
      const edit = () => {
        const parts = [...base]
        for (let i = 1 + random(3); i > 0; i--) {
          const text = Array.from({ length: 1 + random(3) }, () => typed[random(typed.length)]!)
          parts.splice(random(parts.length + 1), 0, ...text)
        }
        return parts.join('')
      }
      const local = edit()
      const target = edit()
      const result = rebased(base.join(''), local, target)
      const seen = JSON.stringify([base.join(''), local, target, result])
      // a half of an emoji alone is not encoded as it is
      expect(result, `seed ${seed}: ${seen}`).toBe(Buffer.from(result).toString())
      const count = (text: string, character: string) => text.split(character).length
      const lost = [...kept, ...typed].filter(
        (character) =>
          count(result, character) < Math.max(count(local, character), count(target, character)),
      )
      expect(lost, `seed ${seed}: ${seen}`).toEqual([])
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

describe('the rules, with the cases that the Android app has as well', () => {
  it.each(cases)('$name', ({ base, server, mine, result }) => {
    expect(rebased(base, mine, server)).toBe(result)
  })
})

describe('text of which the server has a part', () => {
  it('is there once in random texts, and what the server has stays', () => {
    for (let seed = 0; seed < 5000; seed++) {
      const random = randomNumbers(seed)
      const lines = Array.from({ length: 3 + random(6) }, (_, i) => `Zeile ${i} mit Text ${i}.`)
      const typed = lines.map((_, i) => (random(2) ? `Neu ${i} von Anna, ${random(100)}` : ''))
      // the server has the first characters of each, and Ben changed other lines
      const sent = typed.map((text) => text.slice(0, random(text.length + 1)).trimEnd())
      const page = (texts: string[], word: string) =>
        lines
          .map((line, i) => {
            const mine = texts[i] ? `${texts[i]}\n` : ''
            return `${typed[i] || typed[i + 1] ? line : line.replace('Text', word)}\n${mine}`
          })
          .join('')
      const none = lines.map(() => '')
      expect(
        rebased(page(none, 'Text'), page(typed, 'Text'), page(sent, 'Bild')),
        `seed ${seed}`,
      ).toBe(page(typed, 'Bild'))
    }
  })
})

describe('a paragraph that I deleted, and the server got only that', () => {
  it('leaves all that I wrote after it as it is', () => {
    const sentences = [
      'Wir fahren im Sommer an die See.',
      'Das Haus liegt direkt am Strand.',
      'Der Hund kommt mit.',
      'Anna bucht das Haus.',
      'Wir brauchen Sonnencreme!',
      'Haben wir genug Handtücher?',
      'Am Freitag gibt es Fisch.',
      'Oma kommt am Sonntag.',
    ]
    for (let seed = 0; seed < 10_000; seed++) {
      const random = randomNumbers(seed)
      const pool = [...sentences]
      const paragraphs = Array.from({ length: 3 + random(2) }, () =>
        Array.from({ length: 1 + random(2) }, () => pool.splice(random(pool.length), 1)[0]!).join(
          ' ',
        ),
      )
      const rest = put(paragraphs, random(paragraphs.length), 1)
      const at = random(rest.length)
      const line = rest[at]!
      const words = line.split(' ')
      const mine = [
        put(rest, at, 1, `\n${line}`),
        put(rest, at, 0, 'Bitte noch Brot kaufen.'),
        put(rest, at, 1, put(words, random(words.length + 1), 0, 'noch').join(' ')),
        put(rest, at, 1, `${line} Bitte noch Brot kaufen.`),
      ][random(4)]!
      const [base, target, local] = [paragraphs, rest, mine].map((x) => `${x.join('\n\n')}\n`)
      expect(rebased(base!, local!, target!), `seed ${seed}: ${base}`).toBe(local)
    }
  })
})

describe('text that I only added', () => {
  it.each([
    ['blank lines', ['']],
    ['equal lines', ['x', '---', '']],
  ])('takes nothing of others with it, in random lists with %s', (_, fill) => {
    const items = ['Milch', 'Brot kaufen', 'Haus streichen', 'Regen']
    const words = ['bald', 'morgen', 'zusammen', ...fill]
    for (let seed = 0; seed < 10_000; seed++) {
      const random = randomNumbers(seed)
      const page = Array.from({ length: 2 + random(5) }, (_, i) => [
        ...(random(2) ? [fill[random(fill.length)]!] : []),
        `${items[random(items.length)]} ${10 + i}`,
      ]).flat()
      page.push(...fill.slice(random(fill.length + 1)))
      const mine = [...page]
      for (let i = 1 + random(4); i > 0; i--) {
        const word = words[random(words.length)]!
        const at = random(mine.length)
        const line = mine[at]!.split(' ')
        if (random(2)) mine.splice(at, 0, word)
        else {
          line.splice(random(line.length + 1), 0, word)
          mine[at] = line.join(' ').trim()
        }
      }
      // the other one changes one number
      const numbered = page.flatMap((line, i) => (/ 1\d$/.test(line) ? [i] : []))
      const at = numbered[random(numbered.length)]!
      const theirs = [...page]
      theirs[at] = random(2) ? `${page[at]}77` : page[at]!.replace(/ 1\d$/, ' 77')
      const [base, local, target] = [page, mine, theirs].map((lines) => `${lines.join('\n')}\n`)
      const [before] = / \d+$/.exec(page[at]!)!
      const [after] = / \d+$/.exec(theirs[at]!)!
      // in one piece, in its line, and all else as I typed it
      const wanted = local!.replace(new RegExp(`${before}\\b`), after)
      expect(rebased(base!, local!, target!), `seed ${seed}: ${base}`).toBe(wanted)
    }
  })
})

describe('when both type words anywhere', () => {
  it.each([
    ['only that', false],
    ['and I replace a line', true],
  ])('keeps the words whole, and the lines nobody touched: %s', (_, isReplacing) => {
    const names = ['Milch', 'Brot', 'Eier', 'Tee', 'Kaffee', 'Haus streichen', '']
    for (let seed = 0; seed < 10_000; seed++) {
      const random = randomNumbers(seed)
      const typed: string[] = []
      const word = () => {
        const letters = Array.from({ length: 3 + random(5) }, () => 97 + random(26))
        typed.push(String.fromCharCode(...letters) + typed.length)
        return typed.at(-1)!
      }
      // with blank lines, and lines that are there twice
      const page = Array.from({ length: 3 + random(6) }, (_, i) =>
        `${names[random(names.length)]}${random(2) ? ` ${10 + i}` : ''}`.trim(),
      )
      const type = (lines: string[]) => {
        for (let i = 1 + random(3); i > 0; i--) {
          const at = random(lines.length)
          const kind = random(3)
          if (kind === 0) lines.splice(at, 0, word())
          else lines[at] = (kind === 1 ? `${lines[at]} ${word()}` : `${word()} ${lines[at]}`).trim()
        }
        return lines
      }
      const start = [...page]
      if (isReplacing) start[random(start.length)] = word()
      const mine = type(start)
      const theirs = type([...page])
      const [base, local, target] = [page, mine, theirs].map((lines) => `${lines.join('\n')}\n`)
      const result = rebased(base!, local!, target!)
      const seen = JSON.stringify([base, local, target, result])
      const words = new Set(result.split(/\s/))
      expect(
        typed.filter((x) => !words.has(x)),
        `seed ${seed}: ${seen}`,
      ).toEqual([])
      const count = (lines: string[], line: string) => lines.filter((x) => x === line).length
      const lost = page.filter((line) => {
        const before = count(page, line)
        const isUntouched = count(mine, line) === before && count(theirs, line) === before
        return line && isUntouched && count(result.split('\n'), line) < before
      })
      expect(lost, `seed ${seed}: ${seen}`).toEqual([])
    }
  })
})

describe('text that both changed', () => {
  it('keeps a deleted line only when others put more than a word into it', () => {
    const base = 'erste Zeile\nzwete Zeile\ndritte Zeile\n'
    const local = 'erste Zeile\ndritte Zeile\n'
    expect(rebased(base, local, 'erste Zeile\nzweite Zeile\ndritte Zeile\n')).toBe(local)
    const longer = 'erste Zeile\nzwete und eine halbe Zeile\ndritte Zeile\n'
    expect(rebased(base, local, longer)).toBe(longer)
  })

  it('leaves the lines alone that nobody touched, next to deleted, replaced and moved ones', () => {
    for (let seed = 0; seed < 20_000; seed++) {
      const random = randomNumbers(seed)
      const names = ['Milch', 'Brot', 'Eier', 'Tee', 'Kaffee', 'Butter', 'Mehl', 'Salz']
      const list = names
        .slice(0, 4 + random(5))
        .map((name) => name + ['', ' 10', ' holen'][random(3)])
      const from = random(list.length)
      const count = 1 + random(2)
      const touched = list.slice(from, from + count)
      const rest = put(list, from, count)
      const edit = random(4)
      const mine = [
        rest,
        put(rest, from, 0, 'Saft'),
        put(rest, from, 0, 'alles erledigt'),
        put(rest, random(rest.length + 1), 0, ...touched),
      ][edit]!
      const at = from + random(touched.length)
      const line = list[at]!
      const kind = random(11)
      const theirs = [
        put(list, at, 1, `${line}77`),
        put(list, at, 1, `${line} 3 Liter`),
        put(list, at, 1, 'Obst'),
        put(list, at, 1, 'Obst und Nudeln'),
        put(list, at + random(2), 0, 'Obst'),
        put(list, at, 1, `${line} 3 Liter`, 'Obst'),
        put(list, at, 1),
        put(list, from, count, 'gestern Brot'),
        put(list, from, count, 'Obst'),
        put(list, at, 1, `frische ${line}`),
        put(list, at, 1, `ganz viel ${line}`, 'Obst'),
      ][kind]!
      const text = (lines: string[]) => lines.map((x) => `${x}\n`).join('')
      const result = rebased(text(list), text(mine), text(theirs))
      const lines = result.split('\n')
      const typed = edit === 1 ? ['Saft'] : edit === 2 ? ['alles', 'erledigt'] : []
      expect(
        [
          ...[...rest, ...([4, 5, 10].includes(kind) ? ['Obst'] : [])].filter(
            (x) => !lines.includes(x),
          ),
          ...typed.filter((word) => !result.split(/\s/).some((x) => x.startsWith(word))),
        ],
        `seed ${seed}: ${JSON.stringify([list, mine, theirs, result])}`,
      ).toEqual([])
    }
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
  it('finds the parts the server has of an edit in each line', () => {
    const page = (text: string) => Array.from({ length: 4000 }, (_, i) => `${i}${text}\n`).join('')
    expect(rebased(page(''), page(' Hallo Welt'), page(' Hallo'))).toBe(page(' Hallo Welt'))
  })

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

describe('when the time runs out', () => {
  afterEach(() => vi.restoreAllMocks())

  it('does not take my text for the result, and keeps what others wrote', () => {
    const base = 'eins\n\nzwei\n\ndrei\n'
    const local = 'eins\n\ndrei neu\n'
    const target = 'eins\n\ndrei\n'
    expect(onTop(base, local, target)).not.toBeNull()
    let now = 0
    // each look at the clock is ten seconds later
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 10_000))
    expect(onTop(base, local, target)).toBeNull()
    expect(rebased(base, local, `${target}Ben\n`)).toContain('Ben\n')
    expect(rebased(base, local, target)).toBe(local)
  })
})
