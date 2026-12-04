import { describe, expect, it } from 'vitest'

import { spansIn } from '@/composables/syntaxHighlights'

import { MAX_HIGHLIGHT_LENGTH, syntaxSpans } from './syntaxSpans'

const textOf = (text: string, spans: { from: number; to: number }[]) =>
  spans.map(({ from, to }) => text.slice(from, to))

describe('syntaxSpans', () => {
  it('colours a page as the editor does, in order and without overlaps', () => {
    const text = 'Some **bold** and `code` and a [link](x.md)'
    const spans = syntaxSpans(text)!
    expect(textOf(text, spans)).toEqual(expect.arrayContaining(['bold', 'code', 'link']))
    for (let i = 1; i < spans.length; i++)
      expect(spans[i]!.from).toBeGreaterThanOrEqual(spans[i - 1]!.to)
    // and puts the editor's styles on the page
    expect(document.querySelector('style[data-syntax-spans]')?.textContent).toMatch(/font-weight/)
  })

  it('keeps the colour of a token that began before the piece', () => {
    const text = 'Vorher **ein langer fetter Satz** danach'
    const piece = spansIn(syntaxSpans(text)!, 15, 30)
    expect(textOf(text.slice(15, 30), piece)).toContain('nger fetter Sat')
  })

  it('leaves very long pages plain', () => {
    expect(syntaxSpans('a'.repeat(MAX_HIGHLIGHT_LENGTH + 1))).toBeNull()
  })
})
