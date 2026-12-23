import { expect, test } from './fixtures'
import {
  backendRequest,
  documentContent,
  editorText,
  login,
  openEditor,
  testName,
  typeAt,
  emptyPage,
  uploadResource,
} from './helpers'
import { storedCopyText } from './storedCopies'

// small PNGs of different widths: 1 and 2 pixels
const PNG_1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const PNG_2 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4z8AARAAI/gH/xp559wAAAABJRU5ErkJggg==',
  'base64',
)

type Item = { id: string; name: string }

async function create(kind: 'section' | 'document', name: string, parent?: string): Promise<Item> {
  const root = (await (await backendRequest('GET', '/section/')).json()) as Item
  const response = await backendRequest('POST', `/${kind}/`, { parent: parent ?? root.id, name })
  expect(response.ok).toBe(true)
  const item = (await response.json()) as Item
  if (kind === 'document') await emptyPage(item.id)
  return item
}

async function rename(kind: 'section' | 'document', id: string, name: string): Promise<Item> {
  const response = await backendRequest('PUT', `/${kind}/${id}/`, { name })
  expect(response.ok).toBe(true)
  return (await response.json()) as Item
}

test('an open page follows a rename made while it was offline', async ({
  page,
  context,
}, testInfo) => {
  const folder = await create('section', testName('Umbenannt', testInfo))
  const doc = await create('document', 'Alt', folder.id)
  await login(page)
  await openEditor(page, doc.id)
  await typeAt(page, 'end', 'Start.')
  await expect.poll(() => documentContent(doc.id)).toBe('Start.')

  await context.setOffline(true)
  await expect(page.getByTestId('connection-state')).toHaveAttribute('title', /Offline/, {
    timeout: 20_000,
  })
  await typeAt(page, 'end', ' Offline.')
  const renamed = await rename('document', doc.id, 'Neu')
  // the id stays the same through the rename
  expect(renamed.id).toBe(doc.id)
  await context.setOffline(false)

  await expect(page.getByTestId('document-title')).toHaveText('Neu', { timeout: 30_000 })
  await expect(page).toHaveURL(new RegExp(`/document/${doc.id}$`))
  await expect(page.getByTestId('connection-state')).toHaveAttribute('title', 'Saved', {
    timeout: 20_000,
  })
  await expect.poll(() => documentContent(renamed.id)).toBe('Start. Offline.')
  expect(await editorText(page)).toBe('Start. Offline.')
})

test('offline edits of a closed page reach it after it moved', async ({
  page,
  context,
}, testInfo) => {
  const folder = await create('section', testName('Später', testInfo))
  const doc = await create('document', 'Alt', folder.id)
  await login(page)
  await openEditor(page, doc.id)
  await typeAt(page, 'end', 'Start.')
  await expect.poll(() => documentContent(doc.id)).toBe('Start.')
  await context.setOffline(true)
  await expect(page.getByTestId('connection-state')).toHaveAttribute('title', /Offline/, {
    timeout: 20_000,
  })
  await typeAt(page, 'end', ' Offline.')
  // leave the page while offline; the copy stays in IndexedDB (written 300 ms after the last
  // change, or when the page is hidden)
  await expect.poll(() => storedCopyText(page, doc.id)).toBe('Start. Offline.')
  await page.close()

  const renamed = await rename('document', doc.id, 'Neu')
  expect(renamed.id).toBe(doc.id)
  await context.setOffline(false)
  const again = await context.newPage()
  // a link or bookmark from before the move: the id is the same
  await again.goto(`/document/${doc.id}`)
  await again.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(again.getByTestId('document-title')).toHaveText('Neu', { timeout: 30_000 })
  await expect(again).toHaveURL(new RegExp(`/document/${doc.id}$`))
  await expect.poll(() => documentContent(renamed.id), { timeout: 20_000 }).toBe('Start. Offline.')
})

test('folders follow moves: open views and old links', async ({ page }, testInfo) => {
  const folder = await create('section', testName('Verschoben', testInfo))
  await login(page)
  await page.goto(`/section/${folder.id}`)
  await expect(page.locator('main')).toContainText('Nothing here yet')

  // someone else renames the open folder
  const renamed = await rename('section', folder.id, `${folder.name} neu`)
  expect(renamed.id).toBe(folder.id)
  await expect(page.getByTestId('section-title')).toHaveText(`${folder.name} neu`)
  await expect(page).toHaveURL(new RegExp(`/section/${folder.id}$`))

  // a bookmark from before
  await page.goto(`/section/${folder.id}`)
  await expect(page.getByTestId('section-title')).toHaveText(`${folder.name} neu`)
  await expect(page).toHaveURL(new RegExp(`/section/${folder.id}$`))
  await expect(page.locator('main')).not.toContainText('Not found')
})

type Folder = Item & { resources: Item[]; documents: Item[]; subsections: Folder[] }

async function folderOf(id: string): Promise<Folder> {
  return (await (await backendRequest('GET', `/section/${id}/`)).json()) as Folder
}

async function move(type: string, id: string, to: { parent?: string; name?: string }) {
  const response = await backendRequest('POST', '/move/', { type, id, ...to })
  expect(response.ok, await response.clone().text()).toBe(true)
}

test('a page, a folder and a file that move while they are open here keep their offline changes', async ({
  page,
  context,
}, testInfo) => {
  const folder = await create('section', testName('Umzugskiste', testInfo))
  const target = await create('section', testName('Dachboden', testInfo))
  const doc = await create('document', 'Notiz', folder.id)
  const file = await uploadResource(folder.id, 'Bild.png', PNG_1, 'image/png')

  await login(page)
  await openEditor(page, doc.id)
  await typeAt(page, 'end', 'Start.')
  await expect.poll(() => documentContent(doc.id)).toBe('Start.')
  const folderTab = await context.newPage()
  await folderTab.goto(`/section/${folder.id}`)
  await expect(folderTab.getByTestId('section-title')).toHaveText(folder.name)
  const fileTab = await context.newPage()
  await fileTab.goto(`/resource/${file.id}`)
  // its picture is there: a replace offline needs the version of the server
  const image = fileTab.getByTestId('resource-preview').locator('img').first()
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)

  // offline, all three get changes the server does not have
  await context.setOffline(true)
  for (const tab of [page, folderTab, fileTab])
    await tab.evaluate(() => window.dispatchEvent(new Event('offline')))
  await expect(page.getByTestId('connection-state')).toHaveAttribute('title', /Offline/, {
    timeout: 20_000,
  })
  await typeAt(page, 'end', ' Offline.')
  await folderTab
    .getByTestId('file-input')
    .setInputFiles({ name: 'Neu.txt', mimeType: 'text/plain', buffer: Buffer.from('dazu') })
  await expect(folderTab.locator('main')).toContainText(/Neu-[0-9a-f]{4}\.txt/)
  await fileTab.getByTestId('resource-replace').click()
  await fileTab
    .getByTestId('replace-file-input')
    .setInputFiles({ name: 'Bild.png', mimeType: 'image/png', buffer: PNG_2 })
  await expect(fileTab.getByTestId('resource-pending')).toContainText('New version')

  // meanwhile someone else moves the folder, and renames all three
  await move('document', doc.id, { name: 'Zettel' })
  await move('resource', file.id, { name: 'Foto.png' })
  await move('section', folder.id, { parent: target.id, name: 'Karton' })

  await context.setOffline(false)
  for (const tab of [page, folderTab, fileTab])
    await tab.evaluate(() => window.dispatchEvent(new Event('online')))

  // every view stays where it is and shows the new name
  await expect(page.getByTestId('document-title')).toHaveText('Zettel', { timeout: 30_000 })
  await expect(folderTab.getByTestId('section-title')).toHaveText('Karton', { timeout: 30_000 })
  await expect(fileTab.getByTestId('resource-title')).toHaveText('Foto.png', {
    timeout: 30_000,
  })
  await expect(page).toHaveURL(new RegExp(`/document/${doc.id}$`))
  await expect(folderTab).toHaveURL(new RegExp(`/section/${folder.id}$`))
  await expect(fileTab).toHaveURL(new RegExp(`/resource/${file.id}$`))

  // the changes arrive at the new places, and nothing is left at the old one
  await expect.poll(() => documentContent(doc.id), { timeout: 30_000 }).toBe('Start. Offline.')
  await expect
    .poll(
      async () => {
        const content = await backendRequest('GET', `/resource/${file.id}/content/`)
        return Buffer.from(await content.arrayBuffer()).equals(PNG_2)
      },
      { timeout: 30_000 },
    )
    .toBe(true)
  await expect
    .poll(async () => (await folderOf(folder.id)).resources.map((r) => r.name).sort(), {
      timeout: 30_000,
    })
    .toEqual(['Foto.png', expect.stringMatching(/^Neu-[0-9a-f]{4}\.txt$/)])
  expect((await folderOf(target.id)).subsections.map((s) => s.id)).toEqual([folder.id])
  const root = (await (await backendRequest('GET', '/section/')).json()) as Folder
  expect(root.subsections.map((s) => s.name)).not.toContain(folder.name)
})
