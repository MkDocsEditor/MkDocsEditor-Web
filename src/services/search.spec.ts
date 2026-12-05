import { describe, expect, it } from 'vitest'

import { indexTree } from '@/services/treeIndex'
import { sampleTree } from '@/test/fixtures'

import {
  countMatches,
  findExcerpts,
  findMatches,
  isSearchable,
  searchWiki,
  sortByRelevance,
} from './search'
import type { SearchResult } from './search'

describe('findMatches', () => {
  it('ignores case and accents, and marks the original text', () => {
    expect(findMatches('Kürbis und KURBIS', 'kurbis')).toEqual([
      [0, 6],
      [11, 17],
    ])
    expect(findMatches('Kurbis', 'kürbis')).toEqual([[0, 6]])
  })

  it('includes a separate accent in the match', () => {
    const text = 'Ku\u0308rbis!'
    expect(findMatches(text, 'kurbis')).toEqual([[0, 7]])
    expect(findMatches('Ku\u0308', 'ku')).toEqual([[0, 3]])
  })

  it('finds each word in any order and merges overlaps', () => {
    expect(findMatches('Kuchen mit Apfel', 'apfel kuchen')).toEqual([
      [0, 6],
      [11, 16],
    ])
    expect(findMatches('abcd', 'abc bcd')).toEqual([[0, 4]])
  })

  it('takes special characters literally', () => {
    expect(findMatches('a.b axb', 'a.b')).toEqual([[0, 3]])
    expect(findMatches('text', '')).toEqual([])
    expect(findMatches('text', '   ')).toEqual([])
  })
})

describe('countMatches', () => {
  it('counts every word, without accents', () => {
    expect(countMatches('Kürbis und kurbis\nApfel', 'kurbis apfel')).toBe(3)
    expect(countMatches('Text', '')).toBe(0)
  })
})

describe('findExcerpts', () => {
  it('names the nearest heading above and marks every match', () => {
    const page = '# Titel\n\nApfel und Apfel\n\n## Zweiter\n\n- noch ein Apfel\n'
    const excerpts = findExcerpts(page, 'apfel')
    expect(excerpts.map((e) => e.heading)).toEqual(['Titel', 'Zweiter'])
    expect(excerpts[0]!.matches).toEqual([
      [0, 5],
      [10, 15],
    ])
  })

  it('says where each excerpt starts in the page', () => {
    const page = `# Titel\n\n${'v'.repeat(30)} Apfel\n- noch ein Apfel\n`
    for (const excerpt of findExcerpts(page, 'apfel'))
      expect(page.slice(excerpt.offset, excerpt.offset + excerpt.text.length)).toBe(excerpt.text)
  })

  it('stops at the limit', () => {
    expect(findExcerpts('Apfel\nApfel\nApfel', 'apfel')).toHaveLength(2)
    expect(findExcerpts('Apfel\nApfel\nApfel', 'apfel', 3)).toHaveLength(3)
  })

  it('names no heading for a match in a heading', () => {
    const excerpts = findExcerpts('# Eins\n\n# Apfel\n', 'apfel')
    expect(excerpts[0]!.heading).toBeNull()
  })

  it('takes 20 characters before and 70 after the first match', () => {
    const before = 'v'.repeat(30)
    const after = 'n'.repeat(100)
    const [excerpt] = findExcerpts(`${before}Apfel${after}`, 'apfel')
    expect(excerpt!.text).toBe(`${'v'.repeat(20)}Apfel${'n'.repeat(70)}`)
    expect(excerpt!.matches).toEqual([[20, 25]])
    expect(excerpt!.truncatedStart).toBe(true)
    expect(excerpt!.truncatedEnd).toBe(true)
  })

  it('skips line markers and does not count them as cut off', () => {
    const [excerpt] = findExcerpts('- Apfel', 'apfel')
    expect(excerpt).toMatchObject({ text: 'Apfel', truncatedStart: false, truncatedEnd: false })
  })

  it('shows the lines with the whole term first, then those with more of its words', () => {
    const page = [
      '# SmartScreen Entrance',
      "The bracket is screwed onto the monitor's VESA 100 × 100 holes.",
      "It ends 38 mm before the monitor's edge.",
      "Distance from the wall to the monitor's back: about 8.5 (magnet)",
      "## The monitor's back (from iiyama's product photos)",
      'Its back is flat.',
    ].join('\n')
    const excerpts = findExcerpts(page, "monitor's back")
    expect(excerpts.map((e) => e.text)).toEqual([
      "rom the wall to the monitor's back: about 8.5 (magnet)",
      "The monitor's back (from iiyama's product photos)",
    ])
    expect(excerpts.map((e) => e.heading)).toEqual(['SmartScreen Entrance', null])
  })

  it('prefers all words apart to some of them, and an earlier line to an equal later one', () => {
    const page = 'Apfel\nBirne\nBirne und Apfel\nApfel und Birne\nApfel Birne'
    expect(findExcerpts(page, 'apfel birne', 4).map((e) => e.text)).toEqual([
      'Apfel Birne',
      'Birne und Apfel',
      'Apfel und Birne',
      'Apfel',
    ])
  })

  it('keeps the page order for a single word', () => {
    expect(findExcerpts('Eins Apfel\nZwei Apfel\nDrei Apfel', 'apfel').map((e) => e.text)).toEqual([
      'Eins Apfel',
      'Zwei Apfel',
    ])
  })

  it('shows a long line around the whole term rather than its first word', () => {
    const line = `Apfel ${'v'.repeat(100)} Apfel Birne`
    const [excerpt] = findExcerpts(line, 'apfel birne')
    expect(excerpt!.text.startsWith('v'.repeat(19) + ' Apfel Birne')).toBe(true)
  })

  it('never cuts an emoji in half', () => {
    const [excerpt] = findExcerpts(`😀${'v'.repeat(19)}Apfel`, 'apfel')
    expect(excerpt!.text.startsWith('😀')).toBe(true)
    expect(excerpt!.matches).toEqual([[21, 26]])
  })
})

describe('sortByRelevance', () => {
  const result = (name: string, matchCount = 0) =>
    ({ item: { name }, title: name, matchCount }) as unknown as SearchResult

  it('prefers the whole name, then its start, a part of it, then the text', () => {
    const sorted = sortByRelevance(
      [result('Zwei', 9), result('Mein Apfel'), result('Apfelkuchen'), result('apfel')],
      ' Apfel ',
    )
    expect(sorted.map((r) => r.item.name)).toEqual(['apfel', 'Apfelkuchen', 'Mein Apfel', 'Zwei'])
  })

  it('then more matches, then the name', () => {
    const sorted = sortByRelevance([result('b', 1), result('c', 5), result('a', 1)], 'apfel')
    expect(sorted.map((r) => r.item.name)).toEqual(['c', 'a', 'b'])
  })
})

describe('searchWiki', () => {
  const index = indexTree(sampleTree())
  const text = (id: string) => (id === 'd-index' ? 'Rezept für Kuchen' : undefined)
  const search = (pageText: (id: string) => string | undefined, term: string) =>
    searchWiki(index, pageText, term).results

  it('finds pages by their text as well as items by their name', () => {
    const results = search(text, 'kuchen')
    const ids = results.map((r) => r.item.id)
    expect(ids).toContain('d-index')
    expect(ids).toContain('s-kuchen')
    expect(ids).toContain('d-apfel')
    const page = results.find((r) => r.item.id === 'd-index')!
    expect(page.matchCount).toBe(1)
    expect(page.path).toEqual([])
    expect(ids.indexOf('s-kuchen')).toBeLessThan(ids.indexOf('d-index'))
  })

  it('finds names and text without accents and in any word order', () => {
    expect(search(text, 'kurbis').map((r) => r.item.id)).toEqual(['d-suppe'])
    const results = search(text, 'kuchen rezept')
    expect(results.map((r) => r.item.id)).toContain('d-index')
    expect(results.find((r) => r.item.id === 'd-index')!.matchCount).toBe(2)
  })

  it('needs every word, in the name or the text of a page', () => {
    const inBoth = (id: string) => (id === 'd-suppe' ? 'mit Ingwer' : undefined)
    expect(search(inBoth, 'kurbis ingwer').map((r) => r.item.id)).toEqual(['d-suppe'])
    expect(search(inBoth, 'kurbis pfeffer')).toEqual([])
  })

  it('does not search for terms that are too short, or the root', () => {
    expect(isSearchable(' a ')).toBe(false)
    expect(isSearchable('a b')).toBe(false)
    expect(isSearchable('\u0308\u0308')).toBe(false)
    expect(isSearchable('a kuchen')).toBe(true)
    expect(search(text, 'k')).toEqual([])
    expect(search(text, 'docs')).toEqual([])
  })

  it('finds pages by the title of their front matter, and shows it', () => {
    const title = (id: string) => (id === 'd-suppe' ? 'Herbstsuppe' : undefined)
    const [result] = searchWiki(index, text, 'herbst', { title }).results
    expect(result!.item.id).toBe('d-suppe')
    expect(result!.title).toBe('Herbstsuppe')
    expect(search(text, 'kuchen').find((r) => r.item.id === 'd-index')!.title).toBe('index')
  })

  it('leaves out the text of pages excluded from search, not their names', () => {
    const textExcluded = (id: string) => id === 'd-index'
    const ids = (term: string) =>
      searchWiki(index, text, term, { textExcluded }).results.map((r) => r.item.id)
    expect(ids('rezept')).not.toContain('d-index')
    expect(ids('index')).toEqual(['d-index'])
  })

  it('keeps the best 50 results and says how many there are', () => {
    const tree = sampleTree()
    for (let i = 0; i < 80; i++) {
      tree.documents.push({
        type: 'document',
        id: `d-${i}`,
        name: `Seite ${i}`,
        filesize: 0,
        modtime: '',
        url: '',
      })
    }
    const pageText = (id: string) => (id === 'd-79' ? 'seite seite seite' : undefined)
    const { results, total } = searchWiki(indexTree(tree), pageText, 'seite')
    expect(total).toBe(80)
    expect(results).toHaveLength(50)
    expect(results[0]!.item.id).toBe('d-79')
    expect(results[0]!.excerpts).toHaveLength(1)
  })
})
