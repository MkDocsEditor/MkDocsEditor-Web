import type { Page } from '@playwright/test'

import { expect, test } from './fixtures'
import { backendRequest, documentContent, login, openFiles, testName, typeAt } from './helpers'

/**
 * Registrations of new pages, folders and files that go twice, because the network changed while
 * the first one was under way (`docs/offline-resources.md` of the backend, section 5).
 */

type Item = { id: string; name: string }
type Section = Item & { subsections: Section[]; documents: Item[] }
type Result = { reservationId: string; state: string; path: string; id: string; heads?: string[] }

const REGISTRATIONS = '**/api/reservations/'

const root = async () => (await (await backendRequest('GET', '/section/')).json()) as Section

async function createPage(page: Page, name: string): Promise<string> {
  await page.getByTestId('create-fab').click()
  await page.getByTestId('create-document').click()
  await page.getByTestId('name-input').locator('input').fill(name)
  await page.getByTestId('name-confirm').click()
  await expect(page).toHaveURL(/\/document\/[0-9a-f-]{36}/)
  return new URL(page.url()).pathname.split('/').pop()!
}

async function register(body: unknown): Promise<Result[]> {
  const response = await backendRequest('POST', '/reservations/', body)
  expect(response.ok).toBe(true)
  return ((await response.json()) as { results: Result[] }).results
}

test('a registration that hangs since before the network was back does not hold up the page', async ({
  page,
}, testInfo) => {
  const name = testName('Haengende Anmeldung', testInfo)
  await login(page)
  let calls = 0
  await page.route(REGISTRATIONS, async (route) => {
    if (route.request().method() !== 'POST' || ++calls > 1) return route.fallback()
    // the server gets it, and the answer never arrives
    await route.fetch()
  })
  await openFiles(page)
  const id = await createPage(page, name)
  await expect.poll(async () => (await root()).documents.filter((d) => d.id === id).length).toBe(1)
  await expect(page.locator('.cm-content')).toBeVisible({ timeout: 30_000 })
  await typeAt(page, 'end', 'Danach.')

  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect.poll(() => calls).toBe(2)
  // long before the first call times out (30 s)
  await expect(page.getByTestId('connection-state')).toHaveAttribute('title', 'Saved', {
    timeout: 10_000,
  })
  await expect.poll(() => documentContent(id)).toContain('Danach.')
  expect((await root()).documents.filter((d) => d.name.startsWith(name))).toHaveLength(1)
})

test('the server creates an item once when its registrations overlap', async ({
  page,
}, testInfo) => {
  const name = testName('Doppelt angemeldet', testInfo)
  await login(page)
  const bodies: string[] = []
  await page.route(REGISTRATIONS, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    bodies.push(route.request().postData()!)
    await route.abort()
  })
  for (let i = 0; i < 3; i++) {
    await openFiles(page)
    await createPage(page, `${name} ${i}`)
  }
  await expect.poll(() => bodies.at(-1)).toContain(`${name} 2.md`)
  const sent = JSON.parse(bodies.at(-1)!) as { items: { reservationId: string }[] }
  expect(sent.items).toHaveLength(3)

  const folders = Array.from({ length: 5 }, (_, i) => ({
    reservationId: crypto.randomUUID(),
    type: 'section',
    path: `${name} Ordner ${i}`,
    mode: 'create',
  }))
  const file = {
    reservationId: crypto.randomUUID(),
    type: 'resource',
    path: `${name}.png`,
    sha256: 'ab'.repeat(32),
    size: 10,
    mimeType: 'image/png',
    mode: 'create',
  }
  const body = { ...sent, items: [...folders, ...sent.items, file] }
  const answers = await Promise.all(Array.from({ length: 6 }, () => register(body)))
  for (const results of answers) {
    // the file waits for its content
    expect(results.map((r) => r.state)).toEqual([...Array<string>(8).fill('done'), 'registered'])
    expect(results.map((r) => r.id)).toEqual(body.items.map((item) => item.reservationId))
    expect(results.map((r) => [r.path, r.heads])).toEqual(answers[0]!.map((r) => [r.path, r.heads]))
  }
  const tree = await root()
  expect(tree.documents.filter((d) => d.name.startsWith(name))).toHaveLength(3)
  expect(tree.subsections.filter((s) => s.name.startsWith(name))).toHaveLength(5)
})
