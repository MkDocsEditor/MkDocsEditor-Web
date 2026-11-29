import { describe, expect, it } from 'vitest'

import { isNewPageText, markCreated, takeCreated } from './newDocument'

describe('newDocument', () => {
  it('tells a just created page once', () => {
    expect(takeCreated('d1')).toBe(false)
    markCreated('d1')
    expect(takeCreated('d2')).toBe(false)
    expect(takeCreated('d1')).toBe(true)
    expect(takeCreated('d1')).toBe(false)
  })

  it('knows the front matter of a new page, and nothing more', () => {
    expect(isNewPageText('---\ntitle: Waschmaschine Anleitung\n---\n\n')).toBe(true)
    expect(isNewPageText("---\ntitle: 'Rezept: Käse # 1'\n---\n\n")).toBe(true)
    expect(isNewPageText('---\ntitle: notes\n---\n\n# Notes\n')).toBe(false)
    expect(isNewPageText('---\ntitle: notes\ntags: [a]\n---\n\n')).toBe(false)
    expect(isNewPageText('')).toBe(false)
  })
})
