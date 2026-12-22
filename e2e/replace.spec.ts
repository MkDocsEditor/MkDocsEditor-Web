import type { Page } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'

import { expect, test } from './fixtures'
import {
  backendRequest,
  bearerToken,
  createDocument,
  login,
  menuAction,
  testName,
  uploadResource,
} from './helpers'
import { BACKEND_URL, E2E_USER } from './ports'

// small PNGs of different widths: 1, 2 and 3 pixels
const PNG_1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const PNG_2 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4z8AARAAI/gH/xp559wAAAABJRU5ErkJggg==',
  'base64',
)
const PNG_3 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAABCAIAAACUgoPjAAAADUlEQVR4nGNgYPgPQQAL/gL+kc2Z/gAAAABJRU5ErkJggg==',
  'base64',
)

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

type Section = {
  id: string
  name: string
  resources: { id: string; name: string }[]
  subsections: Section[]
}

/** Puts a file on the server through the reservations API, as another device would. */
async function serverFile(path: string, bytes: Buffer, base?: Buffer): Promise<void> {
  const reservationId = randomUUID()
  const registered = await backendRequest('POST', '/reservations/', {
    device: 'Laptop',
    items: [
      {
        reservationId,
        type: 'resource',
        path,
        sha256: sha256(bytes),
        size: bytes.length,
        mimeType: 'image/png',
        mode: base ? 'replace' : 'create',
        ...(base ? { base: { sha256: sha256(base) } } : {}),
      },
    ],
  })
  expect(registered.ok, await registered.clone().text()).toBe(true)
  const sent = await fetch(`${BACKEND_URL}/reservations/${reservationId}/content/`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${await bearerToken(E2E_USER)}`,
      'Content-Type': 'application/octet-stream',
      'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}`,
      'X-Requested-With': 'XMLHttpRequest',
    },
    body: new Uint8Array(bytes),
  })
  expect(sent.status, await sent.clone().text()).toBe(201)
}

async function folder(name: string): Promise<Section> {
  const root = (await (await backendRequest('GET', '/section/')).json()) as Section
  return root.subsections.find((s) => s.name === name)!
}

async function newFolder(name: string): Promise<Section> {
  const root = (await (await backendRequest('GET', '/section/')).json()) as Section
  const created = await backendRequest('POST', '/section/', { parent: root.id, name })
  expect(created.ok).toBe(true)
  return (await created.json()) as Section
}

async function content(id: string): Promise<Buffer> {
  return Buffer.from(await (await backendRequest('GET', `/resource/${id}/content/`)).arrayBuffer())
}

/** Opens the file's page and waits until its picture is there (its bytes are in this tab). */
async function openFile(page: Page, id: string, width: number): Promise<void> {
  await page.goto(`/resource/${id}`)
  const image = page.getByTestId('resource-preview').locator('img').first()
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(width)
}

/** A page in the folder `parent` whose text is `text`, as another device would write it. */
async function pageWith(name: string, parent: string, text: string): Promise<string> {
  const id = await createDocument(name, { parent })
  const current = await backendRequest('GET', `/document/${id}/content/`)
  const revision = current.headers.get('etag')?.replace(/"/g, '')
  const written = await backendRequest('PUT', `/document/${id}/content/`, {
    content: text,
    baseRevision: revision,
  })
  expect(written.ok, await written.clone().text()).toBe(true)
  return id
}

async function goOffline(page: Page): Promise<void> {
  await page.context().setOffline(true)
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
}

test('replaces a file with a new version: it keeps its name and id', async ({ page }, testInfo) => {
  const name = testName('Ersetzen', testInfo)
  await newFolder(name)
  await serverFile(`${name}/Bild.png`, PNG_1)
  const file = (await folder(name)).resources[0]!

  await login(page)
  await openFile(page, file.id, 1)
  await page.getByTestId('resource-replace').click()
  await page
    .getByTestId('replace-file-input')
    .setInputFiles({ name: 'anders.png', mimeType: 'image/png', buffer: PNG_2 })
  await expect.poll(() => content(file.id), { timeout: 30_000 }).toEqual(PNG_2)
  expect((await folder(name)).resources.map((r) => r.name)).toEqual(['Bild.png'])
  // the page shows the new version
  const image = page.getByTestId('resource-preview').locator('img').first()
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(2)
})

test('asks again when a new version arrives while the file picker is open', async ({
  page,
}, testInfo) => {
  const name = testName('Rueckfrage', testInfo)
  await newFolder(name)
  await serverFile(`${name}/Hof.png`, PNG_1)
  const file = (await folder(name)).resources[0]!

  await login(page)
  await openFile(page, file.id, 1)
  await page.getByTestId('resource-replace').click()
  // another device changes the file before one is chosen
  await serverFile(`${name}/Hof.png`, PNG_3, PNG_1)
  const image = page.getByTestId('resource-preview').locator('img').first()
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(3)
  await page
    .getByTestId('replace-file-input')
    .setInputFiles({ name: 'Hof.png', mimeType: 'image/png', buffer: PNG_2 })
  await expect(page.getByText('“Hof.png” has changed')).toBeVisible()
  expect(await content(file.id)).toEqual(PNG_3)
  await page.getByTestId('confirm-button').click()
  await expect.poll(() => content(file.id), { timeout: 30_000 }).toEqual(PNG_2)
})

test('a file replaced offline that someone changed meanwhile keeps both, with a notice', async ({
  page,
}, testInfo) => {
  const name = testName('Beide', testInfo)
  await newFolder(name)
  await serverFile(`${name}/Beet.png`, PNG_1)
  const file = (await folder(name)).resources[0]!

  await login(page)
  await openFile(page, file.id, 1)
  await goOffline(page)
  await page.getByTestId('resource-replace').click()
  await page
    .getByTestId('replace-file-input')
    .setInputFiles({ name: 'Beet.png', mimeType: 'image/png', buffer: PNG_2 })
  // it shows the new version from this browser at once
  await expect(page.getByTestId('resource-pending')).toContainText('New version')
  const image = page.getByTestId('resource-preview').locator('img').first()
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(2)

  // meanwhile another device changes the file
  await serverFile(`${name}/Beet.png`, PNG_3, PNG_1)
  await page.context().setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))

  const notice = page.getByTestId('replace-notice')
  await expect(notice).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('replace-notice-text')).toContainText('both versions are kept')
  await expect
    .poll(async () => (await folder(name)).resources.map((r) => r.name).sort())
    .toEqual(['Beet-2.png', 'Beet.png'])
  expect(await content(file.id)).toEqual(PNG_3)

  // use mine in the pages: the file gets this version, the copy goes
  await page.getByTestId('replace-notice-use-mine').click()
  await expect.poll(() => content(file.id), { timeout: 30_000 }).toEqual(PNG_2)
  await expect
    .poll(async () => (await folder(name)).resources.map((r) => r.name), { timeout: 30_000 })
    .toEqual(['Beet.png'])
  await expect(notice).toHaveCount(0)
})

test('a text file that was open can be replaced offline, one never opened says why not', async ({
  page,
}, testInfo) => {
  const section = await newFolder(testName('Textdatei', testInfo))
  const open = await uploadResource(section.id, 'Liste.txt', 'alt', 'text/plain')
  const closed = await uploadResource(section.id, 'Zettel.txt', 'alt', 'text/plain')

  await login(page)
  await page.goto(`/resource/${open.id}`)
  await expect(page.getByTestId('resource-preview')).toContainText('alt')
  await goOffline(page)
  await page.getByTestId('resource-replace').click()
  await page
    .getByTestId('replace-file-input')
    .setInputFiles({ name: 'Liste.txt', mimeType: 'text/plain', buffer: Buffer.from('neu') })
  await expect(page.getByTestId('resource-pending')).toContainText('New version')
  await expect(page.getByTestId('resource-preview')).toContainText('neu')

  await page.locator('main').getByRole('link', { name: section.name }).click()
  await page.locator('main').getByText('Zettel.txt').click()
  await expect(page.getByTestId('resource-title')).toHaveText('Zettel.txt')
  await expect(page.getByTestId('resource-replace')).toBeDisabled()
  await expect(page.getByTestId('resource-replace-blocked')).toContainText('Open the file once')

  await page.context().setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect
    .poll(async () => (await content(open.id)).toString(), { timeout: 30_000 })
    .toBe('neu')
  await expect(page.getByTestId('resource-replace')).toBeEnabled({ timeout: 30_000 })
  expect((await content(closed.id)).toString()).toBe('alt')
})

test('a file deleted offline goes once back online; one changed meanwhile stays, with a notice', async ({
  page,
}, testInfo) => {
  const name = testName('Loeschen', testInfo)
  const section = await newFolder(name)
  await serverFile(`${name}/Weg.png`, PNG_1)
  await serverFile(`${name}/Bleibt.png`, PNG_1)
  const files = (await folder(name)).resources
  const stays = files.find((r) => r.name === 'Bleibt.png')!

  await login(page)
  await page.goto(`/section/${section.id}`)
  const main = page.locator('main')
  // each file was seen in this tab: its version is known
  for (const file of ['Weg.png', 'Bleibt.png']) {
    await main.getByText(file, { exact: true }).click()
    const image = page.getByTestId('resource-preview').locator('img').first()
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
    await page.goBack()
    await expect(page.getByTestId('section-title')).toHaveText(name)
  }

  await goOffline(page)
  for (const file of ['Weg.png', 'Bleibt.png']) {
    const confirm = page.getByTestId('confirm-button')
    await menuAction(page, file, 'Delete…', confirm)
    await confirm.click()
    await expect(main.getByText(file, { exact: true })).toHaveCount(0)
  }
  // nothing reached the server yet; meanwhile another device changes one of them
  expect((await folder(name)).resources).toHaveLength(2)
  await serverFile(`${name}/Bleibt.png`, PNG_2, PNG_1)

  await page.context().setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect
    .poll(async () => (await folder(name)).resources.map((r) => r.name), { timeout: 30_000 })
    .toEqual(['Bleibt.png'])
  await expect(page.getByTestId('delete-notice-text')).toContainText(
    '“Bleibt.png” was changed since you deleted it',
  )
  await expect(main.getByText('Bleibt.png', { exact: true })).toBeVisible()
  expect(await content(stays.id)).toEqual(PNG_2)

  await page.getByTestId('delete-notice-delete').click()
  await expect.poll(async () => (await folder(name)).resources, { timeout: 30_000 }).toEqual([])
  await expect(page.getByTestId('delete-notice')).toHaveCount(0)
})

test('a file replaced offline that someone deleted meanwhile comes back, and can go again', async ({
  page,
}, testInfo) => {
  const name = testName('Zurueck', testInfo)
  await newFolder(name)
  await serverFile(`${name}/Alt.png`, PNG_1)
  const file = (await folder(name)).resources[0]!

  await login(page)
  await openFile(page, file.id, 1)
  await goOffline(page)
  await page.getByTestId('resource-replace').click()
  await page
    .getByTestId('replace-file-input')
    .setInputFiles({ name: 'Alt.png', mimeType: 'image/png', buffer: PNG_2 })
  await expect(page.getByTestId('resource-pending')).toContainText('New version')
  const deleted = await backendRequest('DELETE', `/resource/${file.id}/`)
  expect(deleted.ok).toBe(true)

  await page.context().setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.getByTestId('replace-notice-text')).toContainText('had been deleted', {
    timeout: 30_000,
  })
  const back = (await folder(name)).resources
  expect(back.map((r) => r.name)).toEqual(['Alt.png'])
  expect(await content(back[0]!.id)).toEqual(PNG_2)

  await page.getByTestId('replace-notice-delete-again').click()
  await expect.poll(async () => (await folder(name)).resources, { timeout: 30_000 }).toEqual([])
  await expect(page.getByTestId('replace-notice')).toHaveCount(0)
})

test('"Discard mine" after a replace that kept both deletes only the own copy', async ({
  page,
}, testInfo) => {
  const name = testName('Verwerfen', testInfo)
  await newFolder(name)
  await serverFile(`${name}/Beet.png`, PNG_1)
  const file = (await folder(name)).resources[0]!

  await login(page)
  await openFile(page, file.id, 1)
  await goOffline(page)
  await page.getByTestId('resource-replace').click()
  await page
    .getByTestId('replace-file-input')
    .setInputFiles({ name: 'Beet.png', mimeType: 'image/png', buffer: PNG_2 })
  await expect(page.getByTestId('resource-pending')).toContainText('New version')
  await serverFile(`${name}/Beet.png`, PNG_3, PNG_1)
  await page.context().setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))

  await expect(page.getByTestId('replace-notice-text')).toContainText('both versions are kept', {
    timeout: 30_000,
  })
  await page.getByTestId('replace-notice-discard').click()
  await expect
    .poll(async () => (await folder(name)).resources.map((r) => r.name), { timeout: 30_000 })
    .toEqual(['Beet.png'])
  expect(await content(file.id)).toEqual(PNG_3)
  await expect(page.getByTestId('replace-notice')).toHaveCount(0)
  await expect(page.getByTestId('delete-notice')).toHaveCount(0)
})

test('a file deleted offline that a page links to since stays, with a notice naming the page', async ({
  page,
}, testInfo) => {
  const name = testName('Verlinkt', testInfo)
  const section = await newFolder(name)
  await serverFile(`${name}/Foto.png`, PNG_1)

  await login(page)
  await page.goto(`/section/${section.id}`)
  const main = page.locator('main')
  // seen in this tab: its version is known
  await main.getByText('Foto.png', { exact: true }).click()
  const image = page.getByTestId('resource-preview').locator('img').first()
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
  await page.goBack()
  await expect(page.getByTestId('section-title')).toHaveText(name)
  // the dialog opens online: it knows that no page links to the file; the server goes away then
  const confirm = page.getByTestId('confirm-button')
  const linksLoaded = page.waitForResponse((r) => r.url().includes('/backlinks'))
  await menuAction(page, 'Foto.png', 'Delete…', confirm)
  await linksLoaded
  await goOffline(page)
  await confirm.click()
  await expect(main.getByText('Foto.png', { exact: true })).toHaveCount(0)

  // meanwhile another device writes a page that shows it
  await pageWith('Album', section.id, '![Foto](Foto.png)\n')
  await page.context().setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))

  await expect(page.getByTestId('delete-notice-text')).toContainText('More pages link to', {
    timeout: 30_000,
  })
  await expect(page.getByTestId('delete-notice-text')).toContainText('Album.md')
  await expect(main.getByText('Foto.png', { exact: true })).toBeVisible()
  expect((await folder(name)).resources.map((r) => r.name)).toEqual(['Foto.png'])

  await page.getByTestId('delete-notice-keep').click()
  await expect(page.getByTestId('delete-notice')).toHaveCount(0)
  expect((await folder(name)).resources.map((r) => r.name)).toEqual(['Foto.png'])
})

test('a file deleted with the dialog opened offline stays when a page links to it by then', async ({
  page,
}, testInfo) => {
  const name = testName('Ungeprueft', testInfo)
  const section = await newFolder(name)
  await serverFile(`${name}/Foto.png`, PNG_1)

  await login(page)
  await page.goto(`/section/${section.id}`)
  const main = page.locator('main')
  // seen in this tab: its version is known
  await main.getByText('Foto.png', { exact: true }).click()
  const image = page.getByTestId('resource-preview').locator('img').first()
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
  await page.goBack()
  await expect(page.getByTestId('section-title')).toHaveText(name)

  // offline the links cannot be checked: the dialog says so
  await goOffline(page)
  const confirm = page.getByTestId('confirm-button')
  await menuAction(page, 'Foto.png', 'Delete…', confirm)
  await expect(page.locator('.v-overlay--active .v-card')).toContainText(
    'Links could not be checked with the server',
  )
  await confirm.click()
  await expect(main.getByText('Foto.png', { exact: true })).toHaveCount(0)

  // meanwhile another device writes a page that shows it
  await pageWith('Album', section.id, '![Foto](Foto.png)\n')
  await page.context().setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))

  await expect(page.getByTestId('delete-notice-text')).toContainText('Album.md', {
    timeout: 30_000,
  })
  await expect(main.getByText('Foto.png', { exact: true })).toBeVisible()
  expect((await folder(name)).resources.map((r) => r.name)).toEqual(['Foto.png'])
})
