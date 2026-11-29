import { describe, expect, it } from 'vitest'

import { parseWidth, withWidth } from './imageSize'

describe('withWidth', () => {
  it('limits a wider image to the width', () => {
    expect(withWidth('![Foto](Foto.jpg)', 640, 4000)).toBe('![Foto](Foto.jpg){ width="640" }')
  })

  it('leaves a smaller image at its own size', () => {
    expect(withWidth('![Icon](icon.png)', 640, 200)).toBe('![Icon](icon.png)')
    expect(withWidth('![Icon](icon.png)', 640, 640)).toBe('![Icon](icon.png)')
  })

  it('writes the width when the image does not tell its own', () => {
    expect(withWidth('![Plan](plan.svg)', 320, null)).toBe('![Plan](plan.svg){ width="320" }')
  })

  it('writes nothing for the own size, and nothing for other files', () => {
    expect(withWidth('![Foto](Foto.jpg)', 0, 4000)).toBe('![Foto](Foto.jpg)')
    expect(withWidth('[Plan.pdf](Plan.pdf)', 640, null)).toBe('[Plan.pdf](Plan.pdf)')
  })
})

describe('parseWidth', () => {
  it('reads whole px, else none', () => {
    expect(parseWidth(' 500 ')).toBe(500)
    expect(parseWidth('')).toBe(0)
    expect(parseWidth('abc')).toBe(0)
    expect(parseWidth('-3')).toBe(0)
  })
})
