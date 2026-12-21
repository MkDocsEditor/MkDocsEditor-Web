import { expect, test } from '@playwright/test'

import {
  backendRequest,
  createDocument,
  documentContent,
  editorText,
  login,
  menuAction,
  openEditor,
  testName,
} from './helpers'

// a 1x1 PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

type Section = {
  id: string
  name: string
  resources: { name: string }[]
  subsections: Section[]
}

async function folder(name: string): Promise<Section | undefined> {
  const root = (await (await backendRequest('GET', '/section/')).json()) as Section
  return root.subsections.find((s) => s.name === name)
}

test('uploads files into a folder and pasted images into a page', async ({ page }, testInfo) => {
  const name = testName('Fotos', testInfo)
  const root = (await (await backendRequest('GET', '/section/')).json()) as Section
  const created = await backendRequest('POST', '/section/', { parent: root.id, name })
  expect(created.ok).toBe(true)
  const section = (await created.json()) as Section
  const doc = { id: await createDocument('Album', { parent: section.id }) }

  await login(page)
  await page.goto(`/section/${section.id}`)
  await expect(page.getByTestId('section-title')).toHaveText(name)
  await page.getByTestId('file-input').setInputFiles([
    { name: 'Strand.png', mimeType: 'image/png', buffer: PNG },
    { name: 'Strand.png', mimeType: 'image/png', buffer: PNG },
  ])
  const main = page.locator('main')
  await expect(main.getByText('Strand.png', { exact: true })).toBeVisible()
  await expect(main.getByText('Strand (2).png', { exact: true })).toBeVisible()
  // they upload in the background
  await expect
    .poll(async () => (await folder(name))?.resources.map((r) => r.name).sort())
    .toEqual(['Strand (2).png', 'Strand.png'])

  // pasting an image into the editor uploads it next to the page and embeds it
  await openEditor(page, doc.id)
  await page.locator('.cm-content').click()
  await page.locator('.cm-content').evaluate(
    (el, bytes) => {
      const data = new DataTransfer()
      data.items.add(new File([new Uint8Array(bytes)], 'image.png', { type: 'image/png' }))
      el.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      )
    },
    [...PNG],
  )
  // a generic name gets 4 hex digits of its reservation, so files of different people differ
  const link = /!\[image-[0-9a-f]{4}\]\((image-[0-9a-f]{4}\.png)\)/
  await expect.poll(() => editorText(page)).toMatch(link)
  const file = link.exec(await editorText(page))![1]!
  await expect.poll(() => documentContent(doc.id)).toContain(`(${file})`)
  await expect.poll(async () => (await folder(name))?.resources.map((r) => r.name)).toContain(file)

  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  const image = page
    .getByTestId('markdown-preview')
    .locator(`img[alt="${file.replace(/\.png$/, '')}"]`)
  await expect(image).toBeVisible()
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
})

test('a file pasted offline shows at once and reaches the server when back online', async ({
  page,
}, testInfo) => {
  const name = testName('Offline', testInfo)
  const root = (await (await backendRequest('GET', '/section/')).json()) as Section
  const section = (await (
    await backendRequest('POST', '/section/', { parent: root.id, name })
  ).json()) as Section
  const doc = { id: await createDocument('Notizen', { parent: section.id }) }

  await login(page)
  await openEditor(page, doc.id)
  await page.locator('.cm-content').click()
  await page.context().setOffline(true)
  await expect(page.getByTestId('connection-state')).toHaveAttribute('title', /Offline/, {
    timeout: 20_000,
  })
  await page.locator('.cm-content').evaluate(
    (el, bytes) => {
      const data = new DataTransfer()
      data.items.add(new File([new Uint8Array(bytes)], 'Teller.png', { type: 'image/png' }))
      el.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      )
    },
    [...PNG],
  )
  // offline, every name gets 4 hex digits of its reservation
  const link = /!\[Teller-[0-9a-f]{4}\]\((Teller-[0-9a-f]{4}\.png)\)/
  await expect.poll(() => editorText(page)).toMatch(link)
  const file = link.exec(await editorText(page))![1]!

  // the preview shows it from this browser
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  const image = page.getByTestId('markdown-preview').locator('img').first()
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
  expect((await folder(name))?.resources).toEqual([])

  await page.context().setOffline(false)
  await expect
    .poll(async () => (await folder(name))?.resources.map((r) => r.name), {
      timeout: 30_000,
    })
    .toEqual([file])
  await expect.poll(() => documentContent(doc.id)).toContain(`(${file})`)
})

test('a pasted wide image gets the width last chosen, a small one its own', async ({
  page,
}, testInfo) => {
  const root = (await (await backendRequest('GET', '/section/')).json()) as Section
  const section = (await (
    await backendRequest('POST', '/section/', {
      parent: root.id,
      name: testName('Breit', testInfo),
    })
  ).json()) as Section
  const doc = { id: await createDocument('Panorama', { parent: section.id }) }
  await login(page)
  await openEditor(page, doc.id)
  await page.locator('.cm-content').click()
  const paste = (name: string, width: number) =>
    page.locator('.cm-content').evaluate(
      async (el, { name, width }) => {
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = 20
        canvas.getContext('2d')!.fillRect(0, 0, width, 20)
        const blob = await new Promise<Blob>((done) => canvas.toBlob((b) => done(b!), 'image/png'))
        const data = new DataTransfer()
        data.items.add(new File([blob], name, { type: 'image/png' }))
        el.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
        )
      },
      { name, width },
    )
  await paste('weit.png', 2000)
  await expect.poll(() => editorText(page)).toContain('![weit](weit.png){ width="640" }')
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.press('Enter')
  await paste('klein.png', 100)
  await expect.poll(() => editorText(page)).toContain('\n![klein](klein.png)')
  expect(await editorText(page)).not.toContain('klein.png){')

  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  const image = page.getByTestId('markdown-preview').locator('img[alt="weit"]')
  await expect(image).toBeVisible()
  await expect(image).toHaveAttribute('width', '640')
  // at most as wide as the page: on a phone narrower. Polled: the preview can render the image
  // anew between the checks above and here, and a detached one has no box.
  await expect
    .poll(async () => {
      const width = (await image.boundingBox())?.width ?? 0
      return width > 300 && width <= 640
    })
    .toBe(true)
})

test('a file cancelled offline never reaches the server, which hears of it once back online', async ({
  page,
}, testInfo) => {
  const name = testName('Abbruch', testInfo)
  const root = (await (await backendRequest('GET', '/section/')).json()) as Section
  const section = (await (
    await backendRequest('POST', '/section/', { parent: root.id, name })
  ).json()) as Section

  await login(page)
  await page.goto(`/section/${section.id}`)
  await expect(page.getByTestId('section-title')).toHaveText(name)
  await page.context().setOffline(true)
  await page
    .getByTestId('file-input')
    .setInputFiles([{ name: 'Kiste.png', mimeType: 'image/png', buffer: PNG }])
  const main = page.locator('main')
  const entry = main.getByText(/^Kiste-[0-9a-f]{4}\.png$/)
  await expect(entry).toBeVisible()
  const file = (await entry.textContent())!.trim()

  const confirm = page.getByTestId('confirm-button').filter({ hasText: 'Cancel upload' })
  await menuAction(page, file, 'Cancel upload…', confirm)
  await confirm.click()
  await expect(main.getByText(file, { exact: true })).toHaveCount(0)

  // the server may have heard of it before: it is told to drop it once back online
  const deleted = page.waitForRequest(
    (request) => request.method() === 'DELETE' && /\/reservations\/[^/]+\/$/.test(request.url()),
  )
  await page.context().setOffline(false)
  await deleted
  await page.reload()
  await expect(page.getByTestId('section-title')).toHaveText(name)
  await expect(main.getByText(file, { exact: true })).toHaveCount(0)
  expect((await folder(name))?.resources).toEqual([])
})
