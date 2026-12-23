import { describe, expect, it } from 'vitest'

import { trimEndOf, trimStartOf } from './trim'

describe('trim', () => {
  it('takes all of the characters off one end', () => {
    expect(trimEndOf('//a/b//', '/')).toBe('//a/b')
    expect(trimStartOf('//a/b//', '/')).toBe('a/b//')
    expect(trimEndOf('> \t \t', ' \t')).toBe('>')
    expect(trimEndOf('abc', '/')).toBe('abc')
    expect(trimEndOf('///', '/')).toBe('')
    expect(trimStartOf('///', '/')).toBe('')
    expect(trimEndOf('', '/')).toBe('')
  })
})
