import { expect, test } from '@playwright/test'

import {
  backendRequest,
  createDocument,
  login,
  openEditor,
  testName,
  typeAt,
  uploadResource,
} from './helpers'

/** A tetrahedron of 20 mm, as ASCII STL. */
const STL = `solid t
facet normal 0 0 -1
outer loop
vertex 0 0 0
vertex 20 0 0
vertex 0 20 0
endloop
endfacet
facet normal 0 -1 0
outer loop
vertex 0 0 0
vertex 0 0 20
vertex 20 0 0
endloop
endfacet
facet normal -1 0 0
outer loop
vertex 0 0 0
vertex 0 20 0
vertex 0 0 20
endloop
endfacet
facet normal 1 1 1
outer loop
vertex 20 0 0
vertex 0 0 20
vertex 0 20 0
endloop
endfacet
endsolid t
`

test.describe('3D models', () => {
  test.skip(({ isMobile }) => isMobile, 'the viewer is the same on phones')

  test('shows stills in the preview, opens the viewer and keeps it while typing', async ({
    page,
  }, testInfo) => {
    const name = testName('Modelle', testInfo).replace(/\s+/g, '-')
    const root = ((await (await backendRequest('GET', '/section/')).json()) as { id: string }).id
    const halter = (await uploadResource(root, `${name}-halter.stl`, STL)) as { model?: boolean }
    // backends before model rendering (MkDocsEditor-Backend#141) have no models
    test.skip(halter.model !== true, 'the backend renders no models')
    const dose = await uploadResource(root, `${name}-dose.scad`, 'cube([20, 20, 30]);\n')
    await uploadResource(root, `${name}-kaputt.scad`, 'cube(;\n')
    const id = await createDocument(name)
    const content = await backendRequest('GET', `/document/${id}/content/`)
    const saved = await backendRequest('PUT', `/document/${id}/content/`, {
      content: [
        `![Halter](${name}-halter.stl)`,
        `![Dose](${name}-dose.scad)`,
        `![Kaputt](${name}-kaputt.scad)`,
      ].join('\n\n'),
      baseRevision: content.headers.get('etag')?.replace(/"/g, ''),
    })
    expect(saved.ok).toBe(true)

    await login(page)
    await openEditor(page, id)
    await page.getByRole('button', { name: 'Edit and preview' }).click()
    const previews = page.getByTestId('model-preview')
    await expect(previews).toHaveCount(3)

    // stills of the models that render, a tile without one for the broken file
    for (const index of [0, 1]) {
      const still = previews.nth(index).locator('[data-testid="model-open"] img')
      await expect(still).toHaveAttribute('src', /^blob:/, { timeout: 60_000 })
      await expect
        .poll(() => still.evaluate((img: HTMLImageElement) => img.naturalWidth))
        .toBeGreaterThan(0)
    }
    await expect(previews.nth(2).getByText('Kaputt', { exact: true })).toBeVisible()
    await expect(previews.nth(2).locator('[data-testid="model-open"] img')).toHaveCount(0, {
      timeout: 60_000,
    })

    // the viewer of the OpenSCAD file draws the render
    await previews.nth(1).getByTestId('model-open').click()
    const canvas = previews.nth(1).locator('[data-testid="stl-viewer"] canvas')
    await expect(canvas).toBeVisible({ timeout: 60_000 })
    await canvas.evaluate((el) => el.setAttribute('data-e2e', 'same'))

    // typing renders the preview again: the viewer stays, with its canvas
    await typeAt(page, 'start', 'Neu oben\n\n')
    await expect(page.getByTestId('markdown-preview')).toContainText('Neu oben')
    await expect(previews.nth(1).locator('canvas[data-e2e="same"]')).toBeVisible()

    // a second viewer, then a third: the first one goes back to its still, with its canvas
    await previews.nth(0).getByTestId('model-open').click()
    await expect(page.locator('[data-testid="stl-viewer"] canvas')).toHaveCount(2, {
      timeout: 60_000,
    })
    // OpenSCAD's message for the broken file
    await previews.nth(2).getByTestId('model-open').click()
    await expect(page.locator('[data-testid="stl-viewer"] canvas')).toHaveCount(1)
    await expect(previews.nth(1).getByTestId('model-open')).toBeVisible()
    await expect(previews.nth(2).getByTestId('model-render-error')).toBeVisible({
      timeout: 60_000,
    })
    await page.screenshot({ path: testInfo.outputPath('preview.png') })

    // the file page shows the rendered model above the source
    await page.goto(`/resource/${dose.id}`)
    await expect(page.getByTestId('stl-dimensions')).toContainText('20 × 20 × 30 mm', {
      timeout: 60_000,
    })
    await expect(page.getByTestId('resource-preview')).toContainText('cube([20, 20, 30]);')
    await expect(page.locator('[data-testid="stl-viewer"] canvas')).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('resource.png') })
  })
})
