import { describe, expect, it } from 'vitest'

import { asciiStl, binaryStl, cubeTriangles } from '@/test/stlCube'

import { StlError, boundsOf, formatDimensions, frameDistance, isStl, parseStl, sizeOf } from './stl'

describe('isStl', () => {
  it('knows models by their type, or by the extension before the backend sends one', () => {
    expect(isStl({ name: 'Halter', mimeType: 'model/stl' })).toBe(true)
    expect(isStl({ name: 'Halter.STL' })).toBe(true)
    expect(isStl({ name: 'Halter.step' })).toBe(false)
  })
})

describe('parseStl', () => {
  it('reads a binary model, with normals for triangles without', () => {
    const mesh = parseStl(binaryStl())
    expect(mesh.triangles).toBe(12)
    expect(mesh.positions).toHaveLength(12 * 9)
    // the bottom faces down
    expect([...mesh.normals.slice(0, 3)]).toEqual([0, 0, -1])
    expect(sizeOf(boundsOf(mesh))).toEqual([20, 20, 20])
  })

  it('reads a binary model whose header starts with "solid"', () => {
    expect(parseStl(binaryStl(cubeTriangles(), 'solid but binary')).triangles).toBe(12)
  })

  it('reads an ASCII model', () => {
    const mesh = parseStl(asciiStl(cubeTriangles(10, 5)))
    expect(mesh.triangles).toBe(12)
    expect(boundsOf(mesh)).toEqual({ min: [0, 0, 0], max: [10, 10, 5] })
  })

  it('leaves out a triangle at the end of an ASCII model that is cut off', () => {
    const text = new TextDecoder().decode(asciiStl()).toUpperCase().replace('SOLID', 'solid')
    const cut = text.slice(0, text.lastIndexOf('ENDFACET'))
    expect(parseStl(new TextEncoder().encode(cut).buffer).triangles).toBe(11)
  })

  it('refuses what is no model', () => {
    expect(() => parseStl(new TextEncoder().encode('hello').buffer as ArrayBuffer)).toThrow(
      StlError,
    )
    expect(() => parseStl(asciiStl([]))).toThrow(StlError)
    // a count larger than the file
    const cut = binaryStl().slice(0, 200)
    expect(() => parseStl(cut)).toThrow(StlError)
  })
})

describe('framing', () => {
  it('says the size in mm', () => {
    expect(formatDimensions([20, 20.04, 7.25])).toBe('20 × 20 × 7.3 mm')
  })

  it('puts the camera far enough to see the whole model, also in a narrow view', () => {
    const bounds = boundsOf(parseStl(binaryStl()))
    const radius = Math.hypot(20, 20, 20) / 2
    const wide = frameDistance(bounds, 45, 2)
    expect(wide).toBeCloseTo((radius / Math.sin((22.5 * Math.PI) / 180)) * 1.1)
    // narrower than high: the horizontal angle decides, further away
    expect(frameDistance(bounds, 45, 0.5)).toBeGreaterThan(wide)
  })
})
