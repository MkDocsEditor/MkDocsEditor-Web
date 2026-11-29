/** A cube of `size` (12 triangles) from the origin, as STL: binary or ASCII. For tests. */
export function cubeTriangles(size = 20, height = size): number[][][] {
  const [a, h] = [size, height]
  const c = (x: number, y: number, z: number) => [x * a, y * a, z * h]
  const quads = [
    [c(0, 0, 0), c(0, 1, 0), c(1, 1, 0), c(1, 0, 0)],
    [c(0, 0, 1), c(1, 0, 1), c(1, 1, 1), c(0, 1, 1)],
    [c(0, 0, 0), c(1, 0, 0), c(1, 0, 1), c(0, 0, 1)],
    [c(0, 1, 0), c(0, 1, 1), c(1, 1, 1), c(1, 1, 0)],
    [c(0, 0, 0), c(0, 0, 1), c(0, 1, 1), c(0, 1, 0)],
    [c(1, 0, 0), c(1, 1, 0), c(1, 1, 1), c(1, 0, 1)],
  ]
  return quads.flatMap(([p, q, r, s]) => [
    [p!, q!, r!],
    [p!, r!, s!],
  ])
}

export function binaryStl(triangles = cubeTriangles(), header = 'binary cube'): ArrayBuffer {
  const data = new ArrayBuffer(84 + triangles.length * 50)
  const view = new DataView(data)
  new Uint8Array(data).set(new TextEncoder().encode(header.slice(0, 80)))
  view.setUint32(80, triangles.length, true)
  triangles.forEach((triangle, i) => {
    // normals left at zero, as many exporters write them
    triangle.forEach((corner, v) =>
      corner.forEach((x, c) => view.setFloat32(84 + i * 50 + 12 + v * 12 + c * 4, x, true)),
    )
  })
  return data
}

export function asciiStl(triangles = cubeTriangles()): ArrayBuffer {
  const lines = ['solid cube']
  for (const triangle of triangles) {
    lines.push('  facet normal 0 0 0', '    outer loop')
    for (const [x, y, z] of triangle) lines.push(`      vertex ${x} ${y} ${z}`)
    lines.push('    endloop', '  endfacet')
  }
  lines.push('endsolid cube')
  return new TextEncoder().encode(lines.join('\n')).buffer as ArrayBuffer
}
