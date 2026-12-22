import { readFileSync } from 'node:fs'

import type { Page } from '@playwright/test'

import { expect, test } from './fixtures'
import {
  backendRequest,
  createDocument,
  editorText,
  login,
  openEditor,
  testName,
  uploadResource,
} from './helpers'

// a 1x1 PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

type Section = { id: string; name: string; subsections: Section[] }

async function createFolder(name: string): Promise<Section> {
  const root = (await (await backendRequest('GET', '/section/')).json()) as Section
  const response = await backendRequest('POST', '/section/', { parent: root.id, name })
  expect(response.ok).toBe(true)
  return (await response.json()) as Section
}

async function openDrawer(page: import('@playwright/test').Page, mobile: boolean) {
  if (mobile) await page.getByRole('button', { name: 'Menu' }).click()
  return page.getByTestId('nav-drawer')
}

test('shows files in the tree and on their own page', async ({ page, isMobile }, testInfo) => {
  const name = testName('Dateien', testInfo)
  const folder = await createFolder(name)
  await login(page)
  await page.goto(`/section/${folder.id}`)
  await page.getByTestId('file-input').setInputFiles([
    { name: 'Garten.png', mimeType: 'image/png', buffer: PNG },
    { name: 'Plan.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF') },
    { name: 'Liste.txt', mimeType: 'text/plain', buffer: Buffer.from('Mehl\nZucker\n') },
  ])
  const main = page.locator('main')
  await expect(main.getByText('Liste.txt', { exact: true })).toBeVisible()
  // images get a thumbnail in the folder list
  await expect(main.getByTestId('resource-thumb').locator('img')).toHaveCount(1)

  const drawer = await openDrawer(page, isMobile)
  const files = drawer.getByTestId('tree-resource')
  await expect(files.filter({ hasText: 'Garten.png' })).toBeVisible()
  await expect(files.filter({ hasText: 'Plan.pdf' })).toBeVisible()
  // files can be hidden
  await drawer.getByTestId('tree-toggle-files').click()
  await expect(files).toHaveCount(0)
  await drawer.getByTestId('tree-toggle-files').click()

  await files.filter({ hasText: 'Liste.txt' }).click()
  await expect(page.getByTestId('resource-title')).toHaveText('Liste.txt')
  await expect(page.getByTestId('resource-path')).toContainText(`${name}/Liste.txt`)
  await expect(page.getByTestId('resource-preview')).toContainText('Zucker')

  // rename on the file's page
  await page.getByTestId('resource-rename').click()
  const dialog = page.getByTestId('move-dialog')
  await dialog.getByTestId('move-name').locator('input').fill('Einkauf.txt')
  await expect(dialog.getByTestId('move-new-path')).toContainText('Einkauf.txt')
  await dialog.getByTestId('move-apply').click()
  await expect(page.getByTestId('resource-title')).toHaveText('Einkauf.txt')
})

test('the files panel lists and inserts files of the page', async ({
  page,
  isMobile,
}, testInfo) => {
  const name = testName('Panel', testInfo)
  const folder = await createFolder(name)
  const doc = { id: await createDocument('Seite', { parent: folder.id }) }

  await login(page)
  await openEditor(page, doc.id)
  await page.getByTestId('toggle-files').click()
  const panel = page.getByTestId('resources-panel')
  await expect(panel).toBeVisible()
  await expect(panel).toContainText('This page uses no files yet.')

  // upload from the panel: lands in the page's folder and is inserted at the cursor
  await panel
    .getByTestId('panel-file-input')
    .setInputFiles([{ name: 'Skizze (1).png', mimeType: 'image/png', buffer: PNG }])
  await expect.poll(() => editorText(page)).toContain('![Skizze (1)](Skizze%20%281%29.png)')
  await expect(panel.getByTestId('panel-used')).toContainText('Skizze (1).png')

  // another file of the folder (uploaded elsewhere): a click inserts a link to it
  await uploadResource(folder.id, 'Plan.pdf', '%PDF-1.4\n%%EOF', 'application/pdf')
  await panel.getByTestId('panel-folder').filter({ hasText: 'Plan.pdf' }).click()
  await expect.poll(() => editorText(page)).toContain('[Plan.pdf](Plan.pdf)')

  // a reference to a file that does not exist shows up as not found
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.insertText('\n![weg](fehlt.png)')
  // on phones the panel closes after inserting
  if (isMobile) await page.getByTestId('toggle-files').click()
  await expect(panel.getByTestId('panel-broken')).toContainText('fehlt.png')
})

test('opens a file in a tab of its own, as the server sends it', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'the same on every screen')
  const folder = await createFolder(testName('Öffnen', testInfo))
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>'
  const file = await uploadResource(folder.id, 'Bild.svg', svg, 'image/svg+xml')
  await login(page)
  await page.goto(`/resource/${file.id}`)
  const [tab] = await Promise.all([
    page.context().waitForEvent('page'),
    page.getByTestId('resource-open').click(),
  ])
  await tab.waitForLoadState()
  expect(tab.url()).toMatch(new RegExp(`/resource/${file.id}/content/$`))
  // the file itself, from the server, with the session's cookie: an SVG with its type and the
  // server's policy, not an object URL of this app
  const response = await page.context().request.get(tab.url())
  expect(response.status()).toBe(200)
  expect(response.headers()['content-type']).toBe('image/svg+xml')
  expect(response.headers()['content-security-policy']).toContain("default-src 'none'")
  await expect(tab.locator('rect')).toHaveAttribute('fill', 'red')
  expect(await tab.evaluate(() => window.opener)).toBeNull()
})

test('the keyboard reaches the button to copy an SVG in a page', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'phones have no Tab key')
  const folder = await createFolder(testName('SVG kopieren', testInfo))
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="red"/></svg>'
  await uploadResource(folder.id, 'Bild.svg', svg, 'image/svg+xml')
  const id = await createDocument(testName('Mit Bild', testInfo), { parent: folder.id })
  const current = await backendRequest('GET', `/document/${id}/content/`)
  const written = await backendRequest('PUT', `/document/${id}/content/`, {
    content: '[Davor](https://a.example)\n\n![Bild](Bild.svg)\n\n[Danach](https://b.example)\n',
    baseRevision: current.headers.get('etag')?.replace(/"/g, ''),
  })
  expect(written.ok, await written.clone().text()).toBe(true)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await login(page)
  await page.goto(`/document/${id}`)
  const preview = page.getByTestId('markdown-preview')
  const image = preview.getByRole('img', { name: 'Bild' })
  await expect(image).toHaveAttribute('tabindex', '0')
  const button = page.getByTestId('copy-svg')
  await expect(button).toBeHidden()

  await preview.getByRole('link', { name: 'Davor' }).focus()
  await page.keyboard.press('Tab')
  await expect(image).toBeFocused()
  await expect(button).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(button).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByText('SVG copied')).toBeVisible()
  await page.keyboard.press('Shift+Tab')
  await expect(image).toBeFocused()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(preview.getByRole('link', { name: 'Danach' })).toBeFocused()
  await expect(button).toBeHidden()
})

/** A cube of 20 mm, as an ASCII STL. */
function cubeStl(): string {
  const c = (x: number, y: number, z: number) => `vertex ${x * 20} ${y * 20} ${z * 20}`
  const quads = [
    [c(0, 0, 0), c(0, 1, 0), c(1, 1, 0), c(1, 0, 0)],
    [c(0, 0, 1), c(1, 0, 1), c(1, 1, 1), c(0, 1, 1)],
    [c(0, 0, 0), c(1, 0, 0), c(1, 0, 1), c(0, 0, 1)],
    [c(0, 1, 0), c(0, 1, 1), c(1, 1, 1), c(1, 1, 0)],
    [c(0, 0, 0), c(0, 0, 1), c(0, 1, 1), c(0, 1, 0)],
    [c(1, 0, 0), c(1, 1, 0), c(1, 1, 1), c(1, 0, 1)],
  ]
  const facet = (corners: string[]) =>
    `facet normal 0 0 0\nouter loop\n${corners.join('\n')}\nendloop\nendfacet`
  const facets = quads.flatMap(([p, q, r, s]) => [facet([p!, q!, r!]), facet([p!, r!, s!])])
  return `solid cube\n${facets.join('\n')}\nendsolid cube\n`
}

/**
 * The share of the pixels of the PNG `a` that differ from those of `b`, or, without `b`, from
 * its top left pixel (the background).
 */
async function changed(page: Page, a: Buffer, b?: Buffer): Promise<number> {
  return page.evaluate(
    async ([a, b]) => {
      const read = async (data: string) => {
        const image = await createImageBitmap(await (await fetch(data)).blob())
        const canvas = new OffscreenCanvas(image.width, image.height)
        const context = canvas.getContext('2d')!
        context.drawImage(image, 0, 0)
        return context.getImageData(0, 0, image.width, image.height).data
      }
      const x = await read(a!)
      const y = b ? await read(b) : x.map((_, i) => x[i % 4]!)
      let differ = 0
      for (let i = 0; i < x.length; i += 4)
        if ([0, 1, 2].some((c) => Math.abs(x[i + c]! - y[i + c]!) > 16)) differ++
      return differ / (x.length / 4)
    },
    [a, b].map((png) => png && `data:image/png;base64,${png.toString('base64')}`),
  )
}

test('shows a 3D model that can be turned, and turned back', async ({ page }, testInfo) => {
  const folder = await createFolder(testName('Modell', testInfo))
  const file = await uploadResource(folder.id, 'Würfel.stl', cubeStl())
  await login(page)
  await page.goto(`/resource/${file.id}`)
  await expect(page.getByTestId('stl-dimensions')).toContainText('20 × 20 × 20 mm · 12 triangles')
  const viewer = page.getByTestId('stl-viewer')
  const canvas = viewer.locator('canvas')
  await expect(canvas).toBeVisible()
  // drawn: much of it is not the background; turned with the mouse, it looks different
  const before = await canvas.screenshot()
  expect(await changed(page, before)).toBeGreaterThan(0.1)
  const box = (await canvas.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 20, { steps: 8 })
  await page.mouse.up()
  await expect
    .poll(async () => changed(page, before, await canvas.screenshot()))
    .toBeGreaterThan(0.05)
  // reset: as before (but for the button, which has the focus now)
  await viewer.getByTestId('stl-reset').click()
  await expect.poll(async () => changed(page, before, await canvas.screenshot())).toBeLessThan(0.01)

  // leaving frees its GL context
  await canvas.evaluate((el: HTMLCanvasElement) => {
    ;(window as unknown as { glLost: boolean }).glLost = false
    el.addEventListener('webglcontextlost', () => {
      ;(window as unknown as { glLost: boolean }).glLost = true
    })
  })
  await page.locator('.v-breadcrumbs').getByText(folder.name, { exact: true }).click()
  await expect(viewer).toBeHidden()
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { glLost: boolean }).glLost))
    .toBe(true)
})

test('a link to a file in a page goes to the page of the file', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'the same on every screen')
  const folder = await createFolder(testName('Verlinkte Datei', testInfo))
  const file = await uploadResource(folder.id, 'Liste.txt', 'Mehl\nZucker\n', 'text/plain')
  const doc = { id: await createDocument('Einkauf', { parent: folder.id }) }
  await login(page)
  await openEditor(page, doc.id)
  await page.locator('.cm-content').click()
  await page.keyboard.insertText('[Die Liste](Liste.txt) und [weg](fehlt.txt)')
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  const link = page.getByTestId('markdown-preview').getByRole('link', { name: 'Die Liste' })
  await expect(link).toHaveAttribute('href', `/resource/${file.id}`)

  // Ctrl+click: the page of the file in a new tab
  const [tab] = await Promise.all([
    page.context().waitForEvent('page'),
    link.click({ modifiers: ['ControlOrMeta'] }),
  ])
  await expect(tab.getByTestId('resource-title')).toHaveText('Liste.txt')
  await tab.close()
  await expect(page).toHaveURL(new RegExp(`/document/${doc.id}`))

  // a click: there, in this tab; back to the page
  await link.click()
  await expect(page).toHaveURL(new RegExp(`/resource/${file.id}$`))
  await expect(page.getByTestId('resource-preview')).toContainText('Zucker')
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(`/document/${doc.id}`))

  // a link to nothing stays as written
  await expect(
    page.getByTestId('markdown-preview').getByRole('link', { name: 'weg' }),
  ).toHaveAttribute('href', 'fehlt.txt')
})

test('a file downloads from the menu of the tree, under its name', async ({
  page,
  isMobile,
}, testInfo) => {
  const folder = await createFolder(testName('Herunterladen', testInfo))
  await uploadResource(folder.id, 'Einkauf Liste.txt', 'Mehl\nZucker\n', 'text/plain')
  await login(page)
  await page.goto(`/section/${folder.id}`)
  const drawer = await openDrawer(page, isMobile)
  const file = drawer.getByTestId('tree-resource').filter({ hasText: 'Einkauf Liste.txt' })
  // right click on a desktop, the ⋮ button on a phone
  if (isMobile) await file.getByTestId('item-actions').click()
  else await file.click({ button: 'right' })
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('item-download').click(),
  ])
  expect(download.suggestedFilename()).toBe('Einkauf Liste.txt')
  const saved = await download.path()
  expect(readFileSync(saved, 'utf8')).toBe('Mehl\nZucker\n')
  // the page stays where it was
  await expect(page).toHaveURL(new RegExp(`/section/${folder.id}$`))
})
