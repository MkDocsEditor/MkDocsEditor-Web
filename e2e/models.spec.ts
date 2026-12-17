import { writeFileSync } from 'node:fs'
import path from 'node:path'

import { expect, test } from '@playwright/test'

import { MAIN_WIKI } from './backend'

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

/** Two tetrahedra side by side: 8 triangles, 45 mm wide. */
const TWO_TETRAHEDRA =
  STL.replace('endsolid t\n', '') +
  STL.replace('solid t\n', '').replace(
    /vertex (\S+)/g,
    (_, x: string) => `vertex ${Number(x) + 25}`,
  )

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
    const dose = (await uploadResource(root, `${name}-dose.scad`, 'cube([20, 20, 30]);\n')) as {
      id: string
      model?: boolean
    }
    // without OpenSCAD on its host, the backend renders no .scad files
    test.skip(dose.model !== true, 'the backend cannot render OpenSCAD files')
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

  test('shows a replaced model in the open viewer, where it was turned to', async ({
    page,
  }, testInfo) => {
    const name = testName('Live', testInfo).replace(/\s+/g, '-')
    const root = ((await (await backendRequest('GET', '/section/')).json()) as { id: string }).id
    const file = `${name}-teil.stl`
    const teil = (await uploadResource(root, file, STL)) as { id: string; model?: boolean }
    test.skip(teil.model !== true, 'the backend renders no models')
    const id = await createDocument(name)
    const content = await backendRequest('GET', `/document/${id}/content/`)
    const saved = await backendRequest('PUT', `/document/${id}/content/`, {
      content: `![Teil](${file})`,
      baseRevision: content.headers.get('etag')?.replace(/"/g, ''),
    })
    expect(saved.ok).toBe(true)

    await login(page)
    await page.goto(`/document/${id}`)
    await page.getByTestId('model-open').click()
    const viewer = page.getByTestId('stl-viewer')
    const canvas = viewer.locator('canvas')
    await expect(canvas).toBeVisible({ timeout: 60_000 })
    await expect(viewer).toHaveAttribute('data-triangles', '4')
    await canvas.evaluate((el) => el.setAttribute('data-e2e', 'same'))

    // turn it
    const box = (await canvas.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 40, { steps: 8 })
    await page.mouse.up()
    const turned = await viewer.getAttribute('data-view')

    // replaced on the server (here on disk, as a git pull does): the viewer shows the new model,
    // from where it was turned to
    const onDisk = path.join(MAIN_WIKI, 'docs', file)
    writeFileSync(onDisk, TWO_TETRAHEDRA)
    await expect(viewer).toHaveAttribute('data-triangles', '8', { timeout: 30_000 })
    await expect(viewer).toHaveAttribute('data-view', turned!)
    await expect(viewer.locator('canvas[data-e2e="same"]')).toBeVisible()

    // the file page too
    await page.goto(`/resource/${teil.id}`)
    await expect(viewer).toHaveAttribute('data-triangles', '8', { timeout: 60_000 })
    await viewer.locator('canvas').evaluate((el) => el.setAttribute('data-e2e', 'same'))
    const page2 = (await viewer.locator('canvas').boundingBox())!
    await page.mouse.move(page2.x + page2.width / 2, page2.y + page2.height / 2)
    await page.mouse.down()
    await page.mouse.move(page2.x + page2.width / 2 - 100, page2.y + page2.height / 2, { steps: 8 })
    await page.mouse.up()
    const turnedOnPage = await viewer.getAttribute('data-view')
    writeFileSync(onDisk, STL)
    await expect(viewer).toHaveAttribute('data-triangles', '4', { timeout: 30_000 })
    await expect(viewer).toHaveAttribute('data-view', turnedOnPage!)
    await expect(viewer.locator('canvas[data-e2e="same"]')).toBeVisible()
    await expect(page.getByTestId('stl-dimensions')).toContainText('4 triangles')
  })

  test('shows an OpenSCAD model again when a file it includes changes', async ({
    page,
  }, testInfo) => {
    const name = testName('Include', testInfo).replace(/\s+/g, '-')
    const docs = path.join(MAIN_WIKI, 'docs')
    const part = `${name}-teil.scad`
    writeFileSync(path.join(docs, part), 'cube([10, 10, 10]);\n')
    const root = ((await (await backendRequest('GET', '/section/')).json()) as { id: string }).id
    const main = (await uploadResource(root, `${name}-haupt.scad`, `include <${part}>\n`)) as {
      id: string
      model?: boolean
      modelRevision?: string
    }
    test.skip(main.model !== true, 'the backend cannot render OpenSCAD files')
    test.skip(main.modelRevision === undefined, 'the backend has no model revisions')

    await login(page)
    await page.goto(`/resource/${main.id}`)
    const viewer = page.getByTestId('stl-viewer')
    await expect(page.getByTestId('stl-dimensions')).toContainText('10 × 10 × 10 mm', {
      timeout: 60_000,
    })
    await viewer.locator('canvas').evaluate((el) => el.setAttribute('data-e2e', 'same'))
    const box = (await viewer.locator('canvas').boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 90, box.y + box.height / 2 - 30, { steps: 8 })
    await page.mouse.up()
    const turned = await viewer.getAttribute('data-view')

    // only the included file changes
    writeFileSync(path.join(docs, part), 'cube([30, 10, 10]);\n')
    await expect(page.getByTestId('stl-dimensions')).toContainText('30 × 10 × 10 mm', {
      timeout: 60_000,
    })
    await expect(viewer).toHaveAttribute('data-view', turned!)
    await expect(viewer.locator('canvas[data-e2e="same"]')).toBeVisible()
  })
})
