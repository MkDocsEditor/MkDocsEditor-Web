import { expect, test } from '@playwright/test'

import { backendRequest, documentContent, editorText, login, openEditor, testName } from './helpers'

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
  const doc = (await (
    await backendRequest('POST', '/document/', { parent: section.id, name: 'Album' })
  ).json()) as { id: string }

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
  expect((await folder(name))?.resources.map((r) => r.name).sort()).toEqual([
    'Strand (2).png',
    'Strand.png',
  ])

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
  await expect.poll(() => editorText(page)).toContain('![image](image.png)')
  await expect.poll(() => documentContent(doc.id)).toContain('![image](image.png)')
  expect((await folder(name))?.resources.map((r) => r.name)).toContain('image.png')

  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  const image = page.getByTestId('markdown-preview').locator('img[alt="image"]')
  await expect(image).toBeVisible()
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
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
  const doc = (await (
    await backendRequest('POST', '/document/', { parent: section.id, name: 'Panorama' })
  ).json()) as { id: string }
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
