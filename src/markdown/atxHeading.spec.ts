import { describe, expect, it } from 'vitest'

import { atxHeading } from './atxHeading'

describe('atxHeading', () => {
  it.each([
    ['# Text', 1, 'Text'],
    ['   ###### Text', 6, 'Text'],
    ['## \t Text \t ', 2, 'Text'],
    ['## Text ##', 2, 'Text'],
    ['# Text ## ###', 1, 'Text ##'],
    ['# C#', 1, 'C#'],
    ['# ##', 1, '##'],
    ['# ', 1, ''],
    ['#', 1, undefined],
  ])('reads %j', (line, level, text) => {
    expect(atxHeading(line)).toEqual({ level, text })
  })

  it.each(['Text', '    # code', '####### seven', '#Text', '# two\rlines'])(
    'refuses %j',
    (line) => {
      expect(atxHeading(line)).toBeUndefined()
    },
  )

  it('takes other characters as space when told to', () => {
    expect(atxHeading('#\u00a0Text')).toBeUndefined()
    expect(atxHeading('#\u00a0Text\u00a0#', ' \u00a0')).toEqual({ level: 1, text: 'Text' })
  })
})
