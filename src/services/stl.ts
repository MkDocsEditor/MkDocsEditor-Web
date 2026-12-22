import type { ResourceModel } from '@/api'

import { extensionOf } from './icons'

/**
 * STL (3D models, as 3D printers take them): which files are models, reading them in both forms
 * (binary and ASCII), and their size. The viewer (`StlViewer`) draws what is read here.
 */

/** Larger models are not loaded: the download button instead. */
export const MAX_STL_BYTES = 50 * 1024 * 1024

/** A 3D model: `model/stl` from the backend, or the extension before it says so. */
export function isStl(resource: Pick<ResourceModel, 'name' | 'mimeType'>): boolean {
  return resource.mimeType === 'model/stl' || extensionOf(resource.name) === 'stl'
}

export interface Mesh {
  /** Three corners per triangle, x y z each. */
  positions: Float32Array
  /** The normal of each corner (that of its triangle), x y z each. */
  normals: Float32Array
  triangles: number
}

export interface Bounds {
  min: [number, number, number]
  max: [number, number, number]
}

export class StlError extends Error {}

const HEADER = 80
const BINARY_TRIANGLE = 50

/** Reads an STL file, binary or ASCII. Throws `StlError` if it is neither, or empty. */
export function parseStl(data: ArrayBuffer): Mesh {
  const mesh = isBinary(data) ? parseBinary(data) : parseAscii(data)
  if (mesh.triangles === 0) throw new StlError('The model has no triangles.')
  return mesh
}

/**
 * Binary when the triangle count fits the length exactly. ASCII files start with `solid`, but
 * some binary ones do too (their header), so the length decides first.
 */
function isBinary(data: ArrayBuffer): boolean {
  if (data.byteLength >= HEADER + 4) {
    const count = new DataView(data).getUint32(HEADER, true)
    if (HEADER + 4 + count * BINARY_TRIANGLE === data.byteLength) return true
  }
  const start = new TextDecoder().decode(data.slice(0, Math.min(data.byteLength, 512)))
  // ASCII: `solid`, and soon a facet (or nothing: an empty model)
  return !/^\s*solid\b[\s\S]*?\b(facet|endsolid)\b/i.test(start)
}

function parseBinary(data: ArrayBuffer): Mesh {
  if (data.byteLength < HEADER + 4) throw new StlError('The file is too short for an STL model.')
  const view = new DataView(data)
  const count = view.getUint32(HEADER, true)
  if (HEADER + 4 + count * BINARY_TRIANGLE > data.byteLength)
    throw new StlError('The file is shorter than its triangle count says.')
  const positions = new Float32Array(count * 9)
  const normals = new Float32Array(count * 9)
  for (let i = 0; i < count; i++) {
    const at = HEADER + 4 + i * BINARY_TRIANGLE
    const n = [
      view.getFloat32(at, true),
      view.getFloat32(at + 4, true),
      view.getFloat32(at + 8, true),
    ]
    for (let v = 0; v < 3; v++)
      for (let c = 0; c < 3; c++) {
        positions[i * 9 + v * 3 + c] = view.getFloat32(at + 12 + v * 12 + c * 4, true)
        normals[i * 9 + v * 3 + c] = n[c]!
      }
  }
  fixNormals(positions, normals)
  return { positions, normals, triangles: count }
}

function parseAscii(data: ArrayBuffer): Mesh {
  const text = new TextDecoder().decode(data)
  if (!/^\s*solid/i.test(text)) throw new StlError('This is not an STL model.')
  const positions: number[] = []
  const normals: number[] = []
  const facet = /facet\s+normal\s+(\S+)\s+(\S+)\s+(\S+)/gi
  const facetEnd = /endfacet/gi
  const vertex = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/gi
  for (let match = facet.exec(text); match; match = facet.exec(text)) {
    const start = facet.lastIndex
    facetEnd.lastIndex = start
    const end = facetEnd.exec(text)
    if (!end) break
    facet.lastIndex = facetEnd.lastIndex
    const n = [Number(match[1]), Number(match[2]), Number(match[3])]
    const corners = [...text.slice(start, end.index).matchAll(vertex)].map((v) => [
      Number(v[1]),
      Number(v[2]),
      Number(v[3]),
    ])
    if (corners.length !== 3 || corners.flat().some((x) => !Number.isFinite(x)))
      throw new StlError('A triangle of the model is broken.')
    for (const corner of corners) {
      positions.push(...corner)
      normals.push(...n.map((x) => (Number.isFinite(x) ? x : 0)))
    }
  }
  const p = Float32Array.from(positions)
  const ns = Float32Array.from(normals)
  fixNormals(p, ns)
  return { positions: p, normals: ns, triangles: p.length / 9 }
}

/** Triangles without a normal (many exporters write zeros) get the one of their corners. */
function fixNormals(positions: Float32Array, normals: Float32Array): void {
  for (let i = 0; i < positions.length; i += 9) {
    if (normals[i] !== 0 || normals[i + 1] !== 0 || normals[i + 2] !== 0) continue
    const ax = positions[i + 3]! - positions[i]!
    const ay = positions[i + 4]! - positions[i + 1]!
    const az = positions[i + 5]! - positions[i + 2]!
    const bx = positions[i + 6]! - positions[i]!
    const by = positions[i + 7]! - positions[i + 1]!
    const bz = positions[i + 8]! - positions[i + 2]!
    let x = ay * bz - az * by
    let y = az * bx - ax * bz
    let z = ax * by - ay * bx
    const length = Math.hypot(x, y, z) || 1
    x /= length
    y /= length
    z /= length
    for (let v = 0; v < 3; v++) {
      normals[i + v * 3] = x
      normals[i + v * 3 + 1] = y
      normals[i + v * 3 + 2] = z
    }
  }
}

export function boundsOf(mesh: Mesh): Bounds {
  const min: [number, number, number] = [Infinity, Infinity, Infinity]
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
  const p = mesh.positions
  for (let i = 0; i < p.length; i += 3)
    for (let c = 0; c < 3; c++) {
      if (p[i + c]! < min[c]!) min[c] = p[i + c]!
      if (p[i + c]! > max[c]!) max[c] = p[i + c]!
    }
  return { min, max }
}

/** Width, depth and height (x, y, z). STL has no unit; slicers take mm. */
export function sizeOf(bounds: Bounds): [number, number, number] {
  return [0, 1, 2].map((c) => bounds.max[c]! - bounds.min[c]!) as [number, number, number]
}

/** "20 × 20 × 10 mm": at most one decimal, none for whole numbers. */
export function formatDimensions(size: readonly number[]): string {
  const n = (x: number) => String(Math.round(x * 10) / 10)
  return `${size.map(n).join(' × ')} mm`
}

/**
 * How far the camera must be from the centre to see all of the model: the bounding sphere fits
 * the narrower of the vertical field of view `fovDeg` and the horizontal one at `aspect`, with a
 * margin.
 */
export function frameDistance(bounds: Bounds, fovDeg: number, aspect: number): number {
  const radius = Math.max(Math.hypot(...sizeOf(bounds)) / 2, 1e-6)
  const vertical = (fovDeg * Math.PI) / 180
  const horizontal = 2 * Math.atan(Math.tan(vertical / 2) * aspect)
  const fov = Math.min(vertical, horizontal)
  return (radius / Math.sin(fov / 2)) * 1.1
}
