import { describe, expect, it } from 'vitest'

import { isGenericName } from '@/services/upload'
import { parseStl } from '@/services/stl'

import { atxHeadings } from './changeRanges'
import { headingsOf } from './headings'
import { firstHeading } from './pageTitle'
import { findReferences, maskNonReferences } from './references'
import { renderMarkdown } from './render'

const LENGTH = 200_000
const long = (text: string) => text.repeat(LENGTH)

/**
 * Texts that make a regular expression with the wrong shape try every place against every other:
 * that takes a minute at this length, and a few milliseconds when the time grows with the length.
 */
describe('long texts', () => {
  it.each<[string, () => unknown]>([
    ['spaces in a heading', () => headingsOf(`# a${long(' ')}b`)],
    ['spaces in a heading, for changes', () => atxHeadings(`# a${long(' ')}b`)],
    ['spaces in a heading, for the title', () => firstHeading(`# a${long(' ')}b`)],
    ['brackets in a heading', () => headingsOf(`# ${long('[')}`)],
    ['braces in a heading', () => headingsOf(`# ${long('{')}}`)],
    [
      'backticks without an end',
      () => maskNonReferences(Array.from({ length: 1000 }, (_, i) => '`'.repeat(i + 1)).join(' ')),
    ],
    ['spaces in a link', () => findReferences(`[a](${long(' ')}x y`)],
    ['spaces before a title', () => renderMarkdown(`[a](b${long(' ')}"c d)`)],
    ['the attributes of a code block', () => renderMarkdown(`\`\`\`js ${long('a')}\n\`\`\``)],
    ['spaces in a file name', () => isGenericName(`image${long(' ')}x`)],
    [
      'a model without ends of triangles',
      () => {
        const text = `solid a\n${long('facet normal 0 0 1\n')}`
        expect(() => parseStl(new TextEncoder().encode(text).buffer)).toThrow('no triangles')
      },
    ],
  ])('takes no time for %s', (_, run) => {
    const start = performance.now()
    run()
    expect(performance.now() - start).toBeLessThan(2000)
  })
})
