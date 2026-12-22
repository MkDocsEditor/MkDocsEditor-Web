import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import type { Page, Route } from '@playwright/test'

import { MAIN_WIKI } from './backend'
import { expect, test } from './fixtures'
import {
  backendRequest,
  createDocument,
  documentContent,
  editorText,
  login,
  menuAction,
  openFiles,
  testName,
  typeAt,
} from './helpers'
import { storedCopyText } from './storedCopies'

/**
 * Pages and folders created in the browser, offline or while the server cannot be asked
 * (`docs/offline-resources.md` and `docs/stable-ids.md` of the backend). Their id is made here, and
 * the server keeps it.
 */

// a 1x1 PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

type Item = { id: string; name: string }
type Section = Item & { subsections: Section[]; documents: Item[]; resources: Item[] }

const rootFolder = async () => (await (await backendRequest('GET', '/section/')).json()) as Section

async function folder(name: string): Promise<Section | undefined> {
  return (await rootFolder()).subsections.find((s) => s.name === name)
}

async function newFolder(name: string, parent?: string): Promise<Section> {
  const response = await backendRequest('POST', '/section/', {
    parent: parent ?? (await rootFolder()).id,
    name,
  })
  expect(response.ok).toBe(true)
  return (await response.json()) as Section
}

const idOf = (page: Page) => new URL(page.url()).pathname.split('/').pop()!
const state = (page: Page) => page.getByTestId('connection-state')
const main = (page: Page) => page.locator('main')

/** "New page…" or "New folder…" in the open folder. */
async function create(page: Page, kind: 'document' | 'section', name: string): Promise<void> {
  await page.getByTestId('create-fab').click()
  await page.getByTestId(`create-${kind}`).click()
  await page.getByTestId('name-input').locator('input').fill(name)
  await page.getByTestId('name-confirm').click()
}

/** A new page in the open folder, open in the editor. Resolves with its id. */
async function createPage(page: Page, name: string): Promise<string> {
  await create(page, 'document', name)
  await expect(page).toHaveURL(/\/document\/[0-9a-f-]{36}/)
  await expect(page.locator('.cm-content')).toBeVisible({ timeout: 30_000 })
  return idOf(page)
}

/** Opens an entry of the open folder, inside the app: a reload does not work offline. */
async function openEntry(page: Page, name: string): Promise<void> {
  await main(page).getByText(name, { exact: true }).click()
}

/** Offline once the app has loaded what it needs to create a page (`App.vue`, in the background). */
async function goOffline(page: Page, needed = ['DocumentView', 'wasm']): Promise<void> {
  await page.waitForFunction((chunks) => {
    const loaded = performance.getEntriesByType('resource').map((entry) => entry.name)
    return chunks.every((chunk) =>
      loaded.some((name) => name.includes(chunk) && name.includes('.js')),
    )
  }, needed)
  await page.waitForLoadState('networkidle')
  await page.context().setOffline(true)
}

async function goOnline(page: Page): Promise<void> {
  await page.context().setOffline(false)
}

/**
 * Cuts the registrations while everything else works. `lose-answer`: the server gets them, but its
 * answer never arrives.
 */
async function cutRegistrations(page: Page, how: 'block' | 'lose-answer' | { status: number }) {
  const pattern = '**/api/reservations/'
  let cut = true
  const running = new Set<Promise<void>>()
  const answer = async (route: Route) => {
    if (typeof how === 'object')
      return route.fulfill({ status: how.status, json: { code: 'test', message: 'Not now' } })
    if (how === 'lose-answer') await route.fetch()
    return route.abort()
  }
  await page.context().route(pattern, async (route) => {
    if (!cut || route.request().method() !== 'POST') return route.fallback()
    const answering = answer(route)
    running.add(answering)
    await answering
    running.delete(answering)
  })
  return async () => {
    // a registration under way is still cut: `unroute` would let it go through and fail its abort
    cut = false
    await Promise.all(running)
    await page.context().unroute(pattern)
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
  }
}

test('a folder, a page in it and an image in the page, all added offline, land on the server', async ({
  page,
}, testInfo) => {
  const name = testName('Unterwegs', testInfo)
  await login(page)
  await openFiles(page)
  await goOffline(page)

  await create(page, 'section', name)
  await expect(main(page).getByTestId('local-icon')).toHaveCount(1)
  await openEntry(page, name)
  await expect(page.getByTestId('section-title')).toHaveText(name)
  const folderId = idOf(page)
  const id = await createPage(page, 'Beete')
  await expect(state(page)).toHaveAttribute('title', 'Not on the server yet')
  await typeAt(page, 'end', 'Tomaten.\n\n')
  await page.locator('.cm-content').evaluate(
    (el, bytes) => {
      const data = new DataTransfer()
      data.items.add(new File([new Uint8Array(bytes)], 'beet.png', { type: 'image/png' }))
      el.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      )
    },
    [...PNG],
  )
  await expect.poll(() => editorText(page)).toMatch(/!\[[^\]]*\]\(beet[^)]*\.png\)/)
  const text = await editorText(page)
  expect(await folder(name)).toBeUndefined()

  await goOnline(page)
  await expect.poll(() => documentContent(id), { timeout: 30_000 }).toBe(text)
  await expect(state(page)).toHaveAttribute('title', 'Saved')
  // the ids made here are the ids there, and the page stayed open
  const created = (await folder(name))!
  expect(created.id).toBe(folderId)
  expect(created.documents).toMatchObject([{ id, name: 'Beete' }])
  expect(idOf(page)).toBe(id)
  await expect.poll(async () => (await folder(name))!.resources).toHaveLength(1)

  // edits since go through the normal sync, once
  await typeAt(page, 'end', '\nGurken.')
  await expect.poll(() => documentContent(id)).toContain('Gurken.')
  expect((await documentContent(id)).match(/Tomaten\./g)).toHaveLength(1)
  await expect(page.getByTestId('local-icon')).toHaveCount(0)
})

test('a page not registered yet survives a reload, stays searchable, and refused calls are tried again', async ({
  page,
}, testInfo) => {
  const name = testName('Neuladen', testInfo)
  const word = `Zucchini${testInfo.repeatEachIndex}${testInfo.retry}`
  await login(page)
  const restore = await cutRegistrations(page, { status: 503 })
  await openFiles(page)
  const id = await createPage(page, name)
  await typeAt(page, 'end', word)
  await expect.poll(() => storedCopyText(page, id)).toContain(word)

  await page.reload()
  await expect(page.getByTestId('document-title')).toHaveText(name, { timeout: 20_000 })
  await expect(state(page)).toHaveAttribute('title', 'Not on the server yet')
  await expect.poll(() => storedCopyText(page, id)).toContain(word)
  // a busy server is no refusal: no notice
  await expect(page.getByTestId('local-page-notice')).toHaveCount(0)
  // the search has its text after the reload
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await page.getByTestId('search-input').locator('input').fill(word)
  await expect(page.getByTestId('search-result').filter({ hasText: name })).toBeVisible()
  await page.keyboard.press('Escape')

  await restore()
  await expect.poll(() => documentContent(id), { timeout: 30_000 }).toContain(word)
  await expect(state(page)).toHaveAttribute('title', 'Saved')
})

test('a lost answer: the page connects with what the server adopted, and later edits arrive once', async ({
  page,
}, testInfo) => {
  const name = testName('Funkloch', testInfo)
  await login(page)
  const restore = await cutRegistrations(page, 'lose-answer')
  await openFiles(page)
  const id = await createPage(page, name)
  // the server has it, this browser does not know
  await expect.poll(async () => (await rootFolder()).documents.map((d) => d.id)).toContain(id)
  await expect(state(page)).toHaveAttribute('title', 'Not on the server yet')
  await typeAt(page, 'end', 'Danach.')

  await restore()
  await expect(state(page)).toHaveAttribute('title', 'Saved', { timeout: 30_000 })
  await expect.poll(() => documentContent(id)).toBe(`---\ntitle: ${name}\n---\n\nDanach.`)
  expect(await editorText(page)).toBe(`---\ntitle: ${name}\n---\n\nDanach.`)
})

test('a taken name: both pages are kept, links of this browser follow, and the pages can be compared', async ({
  page,
}, testInfo) => {
  const name = testName('Doppelt', testInfo)
  const section = await newFolder(name)
  const linking = await createDocument('Plan', { parent: section.id })
  await login(page)
  await page.goto(`/section/${section.id}`)
  await openEntry(page, 'Plan')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(state(page)).toHaveAttribute('title', 'Saved', { timeout: 30_000 })
  await goOffline(page)
  await expect(state(page)).toHaveAttribute('title', /Offline/, { timeout: 20_000 })
  await typeAt(page, 'end', '[Meine Beete](Beete.md)')
  await page.goBack()
  const id = await createPage(page, 'Beete')
  await typeAt(page, 'end', 'Von Alice.')
  // older than a moment: links to it are looked for
  await page.waitForTimeout(5_000)

  // meanwhile, someone else creates a page of that name
  const other = await createDocument('Beete', { parent: section.id })
  await goOnline(page)

  const notice = page.getByTestId('kept-both-notice')
  await expect(notice).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('kept-both-notice-text')).toContainText('yours is “Beete-2”')
  await expect
    .poll(async () => (await folder(name))!.documents.map((d) => [d.id, d.name]).sort())
    .toEqual(
      [
        [id, 'Beete-2'],
        [linking, 'Plan'],
        [other, 'Beete'],
      ].sort(),
    )
  await expect.poll(() => documentContent(id)).toContain('Von Alice.')

  await page.getByTestId('kept-both-notice-compare').click()
  await expect(page.getByTestId('compare-pages-side')).toHaveCount(2)
  await expect(page.getByTestId('compare-pages')).toContainText('Von Alice.')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('compare-pages')).toHaveCount(0)
  await page.getByTestId('kept-both-notice-keep').click()
  await expect(notice).toHaveCount(0)

  // the link is in the closed page's copy; once it syncs, the server rewrites it
  await page.goto(`/document/${linking}`)
  await expect
    .poll(() => documentContent(linking), { timeout: 30_000 })
    .toBe('[Meine Beete](Beete-2.md)')
})

test('a link to a new page follows its new name, also when the page with the link moved meanwhile', async ({
  page,
}, testInfo) => {
  const section = await newFolder(testName('Umgezogen', testInfo))
  const archive = await newFolder('Archiv', section.id)
  const linking = await createDocument('Plan', { parent: section.id })
  await login(page)
  await page.goto(`/section/${section.id}`)
  await openEntry(page, 'Plan')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(state(page)).toHaveAttribute('title', 'Saved', { timeout: 30_000 })
  await goOffline(page)
  await expect(state(page)).toHaveAttribute('title', /Offline/, { timeout: 20_000 })
  await typeAt(page, 'end', '[Meine Beete](Beete.md)')
  await page.goBack()
  await createPage(page, 'Beete')
  // older than a moment: links to it are looked for
  await page.waitForTimeout(5_000)

  // meanwhile, someone else takes the name, and moves the page with the link
  await createDocument('Beete', { parent: section.id })
  const moved = await backendRequest('POST', '/move/', {
    type: 'document',
    id: linking,
    parent: archive.id,
  })
  expect(moved.ok).toBe(true)
  await goOnline(page)

  await expect(page.getByTestId('kept-both-notice')).toBeVisible({ timeout: 30_000 })
  await page.goto(`/document/${linking}`)
  await expect
    .poll(() => documentContent(linking), { timeout: 30_000 })
    .toBe('[Meine Beete](../Beete-2.md)')
})

test('a folder someone else created meanwhile: the folders merge, and the open one follows', async ({
  page,
}, testInfo) => {
  const name = testName('Gemeinsamer Ordner', testInfo)
  await login(page)
  await openFiles(page)
  await goOffline(page)
  await create(page, 'section', name)
  await openEntry(page, name)
  await expect(page.getByTestId('section-title')).toHaveText(name)
  const id = await createPage(page, 'Meins')
  await page.goBack()
  await expect(page.getByTestId('section-title')).toHaveText(name)

  const theirs = await newFolder(name)
  await createDocument('Ihres', { parent: theirs.id })
  await goOnline(page)

  await expect(page).toHaveURL(new RegExp(`/section/${theirs.id}$`), { timeout: 30_000 })
  await expect(main(page).getByText('Meins', { exact: true })).toBeVisible()
  await expect(main(page).getByText('Ihres', { exact: true })).toBeVisible()
  expect((await folder(name))!.documents.map((d) => d.id)).toContain(id)
  expect((await rootFolder()).subsections.filter((s) => s.name === name)).toHaveLength(1)
})

test('discarding: a page the server never saw goes, one it has already stays', async ({
  page,
}, testInfo) => {
  const name = testName('Verworfen', testInfo)
  const section = await newFolder(name)
  await login(page)
  await page.goto(`/section/${section.id}`)
  await expect(page.getByTestId('section-title')).toHaveText(name)

  await goOffline(page)
  const gone = await createPage(page, 'Weg')
  await typeAt(page, 'end', 'Unsinn')
  await page.goBack()
  await menuAction(page, 'Weg', 'Discard…', page.getByTestId('confirm-button'))
  await page.getByTestId('confirm-button').click()
  await expect(page.getByText('Discarded “Weg”')).toBeVisible()
  await expect(main(page).getByText('Weg', { exact: true })).toHaveCount(0)
  expect(await storedCopyText(page, gone)).toBeNull()
  await goOnline(page)

  // the answer of the registration gets lost
  const restore = await cutRegistrations(page, 'lose-answer')
  const kept = await createPage(page, 'Schon da')
  await expect.poll(async () => (await folder(name))!.documents.map((d) => d.id)).toEqual([kept])
  await page.goBack()
  await restore()
  await expect(async () => {
    // registered in the meantime, or found by the discard: it is an ordinary page either way
    await expect(page.getByTestId('local-icon')).toHaveCount(0, { timeout: 1000 })
  }).toPass({ timeout: 30_000 })
  await expect(main(page).getByText('Schon da', { exact: true })).toBeVisible()
  expect((await folder(name))!.documents.map((d) => d.id)).toEqual([kept])
})

test('a page deleted on the server before this browser heard of it can be created again', async ({
  page,
}, testInfo) => {
  const name = testName('Offline geloescht', testInfo)
  await login(page)
  const restore = await cutRegistrations(page, 'lose-answer')
  await openFiles(page)
  const id = await createPage(page, name)
  await expect.poll(async () => (await rootFolder()).documents.map((d) => d.id)).toContain(id)
  await typeAt(page, 'end', 'Mein Text.')
  const second = await page.context().newPage()
  await second.goto(`/document/${id}`)
  await expect(second.getByTestId('session-message')).toContainText('open in another tab', {
    timeout: 30_000,
  })
  expect((await backendRequest('DELETE', `/document/${id}/`)).ok).toBe(true)

  await restore()
  const notice = page.getByTestId('local-page-notice')
  await expect(notice).toContainText('was deleted on the server', { timeout: 30_000 })
  expect(await editorText(page)).toContain('Mein Text.')
  await page.getByTestId('local-page-notice-retry').click()
  await expect(notice).toHaveCount(0)
  // the open page takes the new id and stays
  await expect(page).not.toHaveURL(new RegExp(id))
  await expect(state(page)).toHaveAttribute('title', 'Saved', { timeout: 30_000 })
  const newId = idOf(page)
  await expect.poll(() => documentContent(newId)).toBe(`---\ntitle: ${name}\n---\n\nMein Text.`)
  expect(await storedCopyText(page, id)).toBeNull()
  // so does the other tab
  await expect(second).toHaveURL(new RegExp(newId))
  await expect(state(second)).toHaveAttribute('title', 'Saved', { timeout: 30_000 })
})

test('a page deleted on the server and restored there gets the text typed meanwhile', async ({
  page,
}, testInfo) => {
  const name = testName('Zurueckgeholt', testInfo)
  await login(page)
  const restore = await cutRegistrations(page, 'lose-answer')
  await openFiles(page)
  const id = await createPage(page, name)
  await expect.poll(async () => (await rootFolder()).documents.map((d) => d.id)).toContain(id)
  await typeAt(page, 'end', 'Mein Text.')
  const file = path.join(MAIN_WIKI, 'docs', `${name}.md`)
  await expect.poll(() => existsSync(file)).toBe(true)
  const text = readFileSync(file)
  expect((await backendRequest('DELETE', `/document/${id}/`)).ok).toBe(true)
  await restore()
  await expect(page.getByTestId('local-page-notice')).toContainText('was deleted on the server', {
    timeout: 30_000,
  })

  // a restore from a backup: the page gets its old id
  writeFileSync(file, text)
  await expect.poll(async () => (await rootFolder()).documents.map((d) => d.id)).toContain(id)
  await expect(page.getByTestId('local-page-notice')).toHaveCount(0, { timeout: 30_000 })
  await expect(state(page)).toHaveAttribute('title', 'Saved', { timeout: 30_000 })
  await expect(page).toHaveURL(new RegExp(id))
  await expect.poll(() => documentContent(id)).toContain('Mein Text.')
  expect((await rootFolder()).documents.filter((d) => d.name.startsWith(name))).toHaveLength(1)
})

test('a second tab only reads a page that is not on the server yet, until the first one closes', async ({
  page,
}, testInfo) => {
  const name = testName('Zwei Tabs', testInfo)
  await login(page)
  const restore = await cutRegistrations(page, 'block')
  await openFiles(page)
  const id = await createPage(page, name)
  await typeAt(page, 'end', 'Eins.')
  await expect.poll(() => storedCopyText(page, id)).toContain('Eins.')

  const second = await page.context().newPage()
  await second.goto(`/document/${id}`)
  // the tab loads the app, the editor and Automerge first, which takes a busy machine longer than
  // the 5 s of an `expect`; the message comes together with the text
  await expect(second.locator('main')).toContainText('Eins.', { timeout: 30_000 })
  await expect(second.getByTestId('session-message')).toContainText('open in another tab')
  await second.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect.poll(() => editorText(second)).toContain('Eins.')
  // it follows what the first one writes
  await typeAt(page, 'end', ' Zwei.')
  await expect.poll(() => editorText(second)).toContain('Eins. Zwei.')

  await page.close()
  await expect(second.getByTestId('session-message')).toHaveCount(0, { timeout: 30_000 })
  await typeAt(second, 'end', ' Drei.')
  await second.context().unroute('**/api/reservations/')
  void restore
  await second.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect
    .poll(() => documentContent(id), { timeout: 30_000 })
    .toBe(`---\ntitle: ${name}\n---\n\nEins. Zwei. Drei.`)
})

test('a page deleted or moved after it was created does not come back in the tree', async ({
  page,
}, testInfo) => {
  const name = testName('Danach weg', testInfo)
  const section = await newFolder(name)
  await login(page)
  await page.goto(`/section/${section.id}`)
  await expect(page.getByTestId('section-title')).toHaveText(name)
  const id = await createPage(page, 'Kurz')
  await expect(state(page)).toHaveAttribute('title', 'Saved', { timeout: 30_000 })
  await page.goBack()
  await expect(main(page).getByText('Kurz', { exact: true })).toBeVisible()
  expect((await backendRequest('DELETE', `/document/${id}/`)).ok).toBe(true)
  await expect(main(page).getByText('Kurz', { exact: true })).toHaveCount(0)
  await page.reload()
  await expect(page.getByTestId('section-title')).toHaveText(name, { timeout: 20_000 })
  await page.waitForTimeout(1_000)
  await expect(main(page).getByText('Kurz', { exact: true })).toHaveCount(0)
})

/** An entry of the open folder with the mark of a page that is only partly on the server. */
const marks = (page: Page) => main(page).getByTestId('local-icon')

for (const reload of [false, true]) {
  const when = reload ? ', also after a reload' : ''
  test(`text typed after the server adopted the page arrives although the page is closed${when}`, async ({
    page,
  }, testInfo) => {
    const name = testName(reload ? 'Zu und neu' : 'Zu', testInfo)
    const section = await newFolder(name)
    await login(page)
    const restore = await cutRegistrations(page, 'lose-answer')
    await page.goto(`/section/${section.id}`)
    const id = await createPage(page, 'Seite')
    await expect.poll(async () => (await folder(name))!.documents.map((d) => d.id)).toEqual([id])
    await typeAt(page, 'end', 'Danach.')
    await expect.poll(() => storedCopyText(page, id)).toContain('Danach.')
    await page.goBack()
    await expect(page.getByTestId('section-title')).toHaveText(name)
    await expect(marks(page)).toHaveCount(1)
    if (reload) {
      await page.reload()
      await expect(page.getByTestId('section-title')).toHaveText(name, { timeout: 20_000 })
      await expect(marks(page)).toHaveCount(1)
    }
    expect(await documentContent(id)).not.toContain('Danach.')

    await restore()
    await expect.poll(() => documentContent(id), { timeout: 30_000 }).toContain('Danach.')
    await expect(marks(page)).toHaveCount(0)
    expect((await documentContent(id)).match(/Danach\./g)).toHaveLength(1)
    await expect(page).toHaveURL(new RegExp(`/section/${section.id}$`))
  })
}

test('a page opened while its text is sent in the background shows that text at once', async ({
  page,
}, testInfo) => {
  const name = testName('Gleichzeitig', testInfo)
  const section = await newFolder(name)
  await login(page)
  const restore = await cutRegistrations(page, 'lose-answer')
  await page.goto(`/section/${section.id}`)
  const id = await createPage(page, 'Seite')
  await expect.poll(async () => (await folder(name))!.documents.map((d) => d.id)).toEqual([id])
  await typeAt(page, 'end', 'Danach.')
  await expect.poll(() => storedCopyText(page, id)).toContain('Danach.')
  await page.goBack()
  await expect(page.getByTestId('section-title')).toHaveText(name)

  // the session in the background gets no answer
  const tickets = '**/api/auth/ws-ticket/'
  const asked = page.waitForRequest(tickets)
  await page.context().route(tickets, () => undefined)
  await restore()
  await asked
  await openEntry(page, 'Seite')
  await expect.poll(() => editorText(page), { timeout: 5_000 }).toContain('Danach.')

  await page.context().unroute(tickets)
  await expect.poll(() => documentContent(id), { timeout: 40_000 }).toContain('Danach.')
  expect((await documentContent(id)).match(/Danach\./g)).toHaveLength(1)
  await expect(state(page)).toHaveAttribute('title', 'Saved')
})

test('text typed while the answer is on its way arrives although the page is closed', async ({
  page,
}, testInfo) => {
  const name = testName('Langsam', testInfo)
  const section = await newFolder(name)
  await login(page)
  await page.context().route('**/api/reservations/', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const response = await route.fetch()
    await new Promise((resolve) => setTimeout(resolve, 5_000))
    return route.fulfill({ response })
  })
  await page.goto(`/section/${section.id}`)
  const id = await createPage(page, 'Seite')
  await typeAt(page, 'end', 'Waehrenddessen.')
  await page.goBack()
  await expect(page.getByTestId('section-title')).toHaveText(name)
  await expect(marks(page)).toHaveCount(1)
  await expect.poll(() => documentContent(id), { timeout: 30_000 }).toContain('Waehrenddessen.')
  await expect(marks(page)).toHaveCount(0)
})

test('a refused page stays in the tree when its folder was renamed, and its notice discards it', async ({
  page,
}, testInfo) => {
  const name = testName('Umzug offline', testInfo)
  const section = await newFolder(name)
  await login(page)
  await cutRegistrations(page, { status: 403 })
  await page.goto(`/section/${section.id}`)
  const id = await createPage(page, `Seite ${name}`)
  await typeAt(page, 'end', 'Mein Text.')
  await expect.poll(() => storedCopyText(page, id)).toContain('Mein Text.')
  const notice = page.getByTestId('local-page-notice')
  await expect(notice).toBeVisible()
  expect((await backendRequest('PUT', `/section/${section.id}/`, { name: `${name} neu` })).ok).toBe(
    true,
  )
  await openFiles(page)
  await expect(main(page).getByText(`${name} neu`, { exact: true })).toBeVisible()
  // its folder is gone under that name: it shows above
  await openEntry(page, `Seite ${name}`)
  await expect(page).toHaveURL(new RegExp(`/document/${id}$`))
  await expect.poll(() => editorText(page)).toContain('Mein Text.')

  await page.getByTestId('local-page-notice-discard').click()
  await page.getByTestId('confirm-button').click()
  await expect(notice).toHaveCount(0)
  await expect.poll(() => storedCopyText(page, id)).toBeNull()
})

test('a refused page shows next to a page of the server with its name', async ({
  page,
}, testInfo) => {
  const name = testName('Gleich', testInfo)
  const section = await newFolder(name)
  await login(page)
  await cutRegistrations(page, { status: 403 })
  await page.goto(`/section/${section.id}`)
  const id = await createPage(page, 'Seite')
  await typeAt(page, 'end', 'Mein Text.')
  await expect.poll(() => storedCopyText(page, id)).toContain('Mein Text.')
  const notice = page.getByTestId('local-page-notice')
  await expect(notice).toBeVisible()
  const other = await createDocument('Seite', { parent: section.id })
  await page.goBack()
  await expect(main(page).getByText('Seite', { exact: true })).toHaveCount(2)
  await expect(marks(page)).toHaveCount(1)

  await page.getByTestId('local-page-notice-discard').click()
  await expect(page.getByRole('dialog')).toContainText('Discard page?')
  await page.getByTestId('confirm-button').click()
  await expect(notice).toHaveCount(0)
  await expect(main(page).getByText('Seite', { exact: true })).toHaveCount(1)
  expect(await storedCopyText(page, id)).toBeNull()
  expect((await folder(name))!.documents.map((d) => d.id)).toEqual([other])
})

test('a refused page stays in the browser, with a notice', async ({ page }, testInfo) => {
  const name = testName('Verboten', testInfo)
  await login(page)
  const restore = await cutRegistrations(page, { status: 403 })
  await openFiles(page)
  const id = await createPage(page, name)
  await typeAt(page, 'end', 'Trotzdem.')
  const notice = page.getByTestId('local-page-notice')
  await expect(notice).toContainText('You may not create it')
  await restore()
  await page.getByTestId('local-page-notice-retry').click()
  await expect(notice).toHaveCount(0)
  await expect.poll(() => documentContent(id), { timeout: 30_000 }).toContain('Trotzdem.')
})

test('prints a page made offline, before anything was printed', async ({ page }, testInfo) => {
  const name = testName('Druck offline', testInfo)
  await page.addInitScript(() => {
    if (window !== window.top) return
    // headless Chrome has no dialog
    const original = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow')!
    Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
      configurable: true,
      get(this: HTMLIFrameElement) {
        const win = original.get!.call(this) as (Window & { print(): void }) | null
        if (win) win.print = () => void Object.assign(window, { printed: true })
        return win
      },
    })
  })
  await login(page)
  await openFiles(page)
  await goOffline(page, ['DocumentView', 'wasm', 'printPage'])
  await createPage(page, name)
  await typeAt(page, 'end', 'Ohne Netz gedruckt.')
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByTestId('print-document').click()
  await page.waitForFunction(() => (window as { printed?: boolean }).printed)
  const printed = await page.locator('[data-testid="print-frame"]').evaluate((iframe) => {
    const doc = (iframe as HTMLIFrameElement).contentDocument!
    return {
      text: doc.querySelector('article.markdown-preview')!.textContent,
      fonts: [...doc.fonts].map((font) => font.status),
    }
  })
  expect(printed.text).toContain('Ohne Netz gedruckt.')
  expect(printed.fonts).toContain('loaded')
  expect(printed.fonts).not.toContain('error')
})

test('a folder the server refuses for its name gets another one, with the page in it', async ({
  page,
}, testInfo) => {
  const name = testName('Gesperrter Ordner', testInfo)
  await login(page)
  await openFiles(page)
  await goOffline(page)
  // on the blacklist of the server
  await create(page, 'section', 'gesperrt')
  await openEntry(page, 'gesperrt')
  const id = await createPage(page, 'Seite')
  await typeAt(page, 'end', 'Bleibt.')
  await expect.poll(() => storedCopyText(page, id)).toContain('Bleibt.')
  await goOnline(page)

  const notice = page.getByTestId('local-page-notice').filter({ hasText: 'folder “gesperrt”' })
  await expect(notice).toBeVisible({ timeout: 30_000 })
  await notice.getByTestId('local-page-notice-rename').click()
  await page.getByTestId('name-input').locator('input').fill(name)
  await page.getByTestId('name-confirm').click()
  await expect(page.getByTestId('local-page-notice')).toHaveCount(0)
  await expect
    .poll(async () => (await folder(name))?.documents.map((d) => d.id), { timeout: 30_000 })
    .toEqual([id])
  await expect.poll(() => documentContent(id), { timeout: 30_000 }).toContain('Bleibt.')
  await expect(state(page)).toHaveAttribute('title', 'Saved', { timeout: 30_000 })
})
