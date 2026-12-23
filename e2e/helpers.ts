import { expect } from '@playwright/test'
import type { Browser, Locator, Page, TestInfo } from '@playwright/test'

import { BACKEND_URL, E2E_USER } from './ports'

export type User = { username: string; password: string }

export async function login(page: Page, user: User = E2E_USER): Promise<void> {
  await page.goto('/')
  await expect(page).toHaveURL(/\/login/)
  const username = page.getByLabel('Username')
  const password = page.getByLabel('Password', { exact: true })
  // The username field focuses itself after mounting. On a slow machine that can happen during
  // a fill and send the text to the wrong field, so check both values and fill again if needed.
  await expect(async () => {
    await username.fill(user.username)
    await password.fill(user.password)
    await expect(username).toHaveValue(user.username, { timeout: 500 })
    await expect(password).toHaveValue(user.password, { timeout: 500 })
  }).toPass({ timeout: 15_000 })
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await skipPasskeyStep(page)
}

/**
 * After a password login, the welcome page may come first: the passkey step for accounts
 * without one, and on phones the Android app hint. Tests that are not about them skip both.
 */
export async function skipPasskeyStep(page: Page): Promise<void> {
  const title = page.getByTestId('dashboard-title')
  await skipWelcome(page, () => expect(title).toBeVisible({ timeout: 1000 }))
}

/** Skips the steps of the welcome page until `arrived` passes. */
export async function skipWelcome(page: Page, arrived: () => Promise<void>): Promise<void> {
  const later = page.getByTestId('passkey-step-later')
  const notNow = page.getByTestId('android-hint-dismiss')
  await expect(async () => {
    if (await later.isVisible()) await later.click()
    if (await notNow.isVisible()) await notNow.click()
    await arrived()
  }).toPass({ timeout: 15_000 })
}

/** The files of the top folder, which `/` shows only when the start page is set to them. */
export async function openFiles(page: Page): Promise<void> {
  await page.goto('/files')
  await expect(page.getByTestId('section-title')).toHaveText('Wiki')
}

/** A logged-in page in its own browser context (own storage, like another device). */
export async function userPage(browser: Browser, user: User, options = {}): Promise<Page> {
  const context = await browser.newContext(options)
  const page = await context.newPage()
  await login(page, user)
  return page
}

const bearerTokens = new Map<string, string>()

/** A bearer session for REST calls from the tests, like a native client gets. */
export async function bearerToken(user: User, baseUrl = BACKEND_URL): Promise<string> {
  const key = `${baseUrl} ${user.username}`
  const cached = bearerTokens.get(key)
  if (cached) return cached
  const response = await fetch(`${baseUrl}/auth/login/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    body: JSON.stringify({
      username: user.username,
      password: user.password,
      sessionType: 'bearer',
      deviceName: 'e2e',
    }),
  })
  const body = (await response.json()) as { token?: string; status?: string }
  if (!response.ok || !body.token)
    throw new Error(`bearer login of ${user.username} failed: ${JSON.stringify(body)}`)
  bearerTokens.set(key, body.token)
  return body.token
}

/** Forgets a cached bearer session (after its sessions were revoked). */
export function forgetBearer(user: User, baseUrl = BACKEND_URL): void {
  bearerTokens.delete(`${baseUrl} ${user.username}`)
}

export async function backendRequest(
  method: string,
  path: string,
  body?: unknown,
  user: User = E2E_USER,
  baseUrl = BACKEND_URL,
): Promise<Response> {
  const send = async () =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await bearerToken(user, baseUrl)}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const response = await send()
  // some requests (app tokens) need a login of the last 10 minutes; the cached one may be older
  // in a long run: a fresh login, once
  if (response.status === 403) {
    const answer = (await response
      .clone()
      .json()
      .catch(() => null)) as { code?: string } | null
    if (answer?.code === 'reauth-required') {
      forgetBearer(user, baseUrl)
      return send()
    }
  }
  return response
}

/** What the backend can do, as it says itself; older ones lack some of it. */
export async function serverFeatures(): Promise<string[]> {
  const info = (await (await fetch(`${BACKEND_URL}/server-info/`)).json()) as {
    features?: string[]
  }
  return info.features ?? []
}

/**
 * A name that is unique per browser project and attempt, so a retry does not collide with what
 * the failed attempt left in the shared test wiki.
 */
export function testName(base: string, testInfo: TestInfo): string {
  const repeat = testInfo.repeatEachIndex > 0 ? ` r${testInfo.repeatEachIndex}` : ''
  return `${base} ${testInfo.project.name}${repeat}${testInfo.retry > 0 ? ` ${testInfo.retry}` : ''}`
}

/**
 * Creates a page over REST in `parent` (the root folder by default) and returns its id. The
 * server starts a new page with front matter that has its title; the page is emptied, as tests
 * expect, unless `frontMatter` keeps it.
 */
export async function createDocument(
  name: string,
  { parent, frontMatter = false }: { parent?: string; frontMatter?: boolean } = {},
): Promise<string> {
  const folder =
    parent ?? ((await (await backendRequest('GET', '/section/')).json()) as { id: string }).id
  const response = await backendRequest('POST', '/document/', { parent: folder, name })
  expect(response.ok).toBe(true)
  const doc = (await response.json()) as { id: string }
  if (!frontMatter) await emptyPage(doc.id)
  return doc.id
}

export type Item = { id: string; name: string }

/** Creates a folder or an empty page in the folder `parent` over REST. */
export async function createItem(
  kind: 'section' | 'document',
  parent: string,
  name: string,
): Promise<Item> {
  const response = await backendRequest('POST', `/${kind}/`, { parent, name })
  expect(response.ok).toBe(true)
  const item = (await response.json()) as Item
  if (kind === 'document') await emptyPage(item.id)
  return item
}

/**
 * Empties a page: the server starts a new page with front matter that has its title, the tests
 * mostly expect it empty.
 */
export async function emptyPage(id: string): Promise<void> {
  const content = await backendRequest('GET', `/document/${id}/content/`)
  const revision = content.headers.get('etag')?.replace(/"/g, '')
  const emptied = await backendRequest('PUT', `/document/${id}/content/`, {
    content: '',
    baseRevision: revision,
  })
  expect(emptied.ok, await emptied.clone().text()).toBe(true)
}

export async function documentContent(id: string): Promise<string> {
  return (await backendRequest('GET', `/document/${id}/content/`)).text()
}

/** Opens a document in edit mode and waits until the editor is connected. */
export async function openEditor(page: Page, id: string): Promise<void> {
  await page.goto(`/document/${id}`)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  // loading the page (Automerge, the server's text) can take more than the default 5 s on a busy
  // machine
  await expect(page.locator('.cm-content')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('connection-state')).toHaveAttribute('title', 'Saved', {
    timeout: 30_000,
  })
}

export function editorText(page: Page): Promise<string> {
  return page.locator('.cm-content').evaluate((el) =>
    [...el.querySelectorAll('.cm-line')]
      .map((line) => {
        const copy = line.cloneNode(true) as HTMLElement
        // remote carets carry the user name as text
        for (const caret of copy.querySelectorAll('.cm-remote-caret')) caret.remove()
        return copy.textContent ?? ''
      })
      .join('\n'),
  )
}

/**
 * Waits until the app has loaded what it needs to create a page without a connection (`App.vue`, in
 * the background): the `needed` chunks, and the scripts and styles they need themselves.
 */
export async function editorLoaded(page: Page, needed = ['DocumentView', 'wasm']): Promise<void> {
  await page.waitForFunction(
    (chunks) => {
      const loaded = performance.getEntriesByType('resource').map((entry) => entry.name)
      const links = document.querySelectorAll<HTMLLinkElement>(
        'link[rel="modulepreload"], link[rel="stylesheet"]',
      )
      return (
        chunks.every((chunk) =>
          loaded.some((name) => name.includes(chunk) && name.includes('.js')),
        ) && [...links].every((link) => loaded.includes(link.href))
      )
    },
    needed,
    { timeout: 30_000 },
  )
}

/** Types at the end (or start) of the document. */
export async function typeAt(page: Page, where: 'start' | 'end', text: string): Promise<void> {
  await page.locator('.cm-content').click()
  await page.keyboard.press(where === 'end' ? 'ControlOrMeta+End' : 'ControlOrMeta+Home')
  await page.keyboard.type(text)
}

/** Waits until the remote caret stands at its place in the text. It may stay up to half a pixel off. */
export async function caretRests(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.locator('.cm-remote-caret').evaluate((caret) => {
        const { e: x, f: y } = new DOMMatrix(getComputedStyle(caret).transform)
        return Math.max(Math.abs(x), Math.abs(y))
      }),
    )
    .toBeLessThan(0.5)
}

/** Uploads a file into a folder over REST. */
export async function uploadResource(
  sectionId: string,
  name: string,
  body: BlobPart,
  type = 'application/octet-stream',
): Promise<{ id: string; name: string }> {
  const form = new FormData()
  form.append('file', new Blob([body], { type }), name)
  const response = await fetch(
    `${BACKEND_URL}/resource/${sectionId}/${encodeURIComponent(name)}/`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${await bearerToken(E2E_USER)}` },
      body: form,
    },
  )
  expect(response.ok).toBe(true)
  return (await response.json()) as { id: string; name: string }
}

/** Who wrote a piece of text, according to the server. */
export async function authorOf(id: string, piece: string): Promise<string | undefined> {
  const text = await documentContent(id)
  const at = text.indexOf(piece)
  const response = await backendRequest('GET', `/document/${id}/authorship/`)
  const { runs } = (await response.json()) as {
    runs: { start: number; end: number; username: string }[]
  }
  return runs.find((run) => run.start <= at && at < run.end)?.username
}

/**
 * Opens the actions menu of an entry and picks an action. A live tree update (another test's
 * edit reaching the disk) can close the menu in between, so this retries until `opens` shows,
 * opening the menu again only when it is not open any more.
 *
 * It waits for the menu's opening animation first. Otherwise Playwright retries the click while
 * the item is "not stable" and scrolls the page on its fourth try. In a long list the menu then
 * repositions between mouse down and up, the click misses the item, and no dialog opens.
 */
export async function menuAction(page: Page, entry: string, action: string, opens: Locator) {
  await expect(async () => {
    const item = page.locator('.v-overlay--active').getByText(action, { exact: true })
    // a menu still open from the try before: clicking its button again would close it
    if (!(await item.isVisible()))
      await page
        .locator('main')
        .getByRole('button', { name: `Actions for ${entry}` })
        .click()
    await item.evaluate((element) => {
      const menu = element.closest('.v-overlay__content') ?? element
      return Promise.all(menu.getAnimations({ subtree: true }).map((a) => a.finished))
    })
    // a busy machine can take more than 2 s to answer a click
    await item.click({ timeout: 5000 })
    await expect(opens).toBeVisible({ timeout: 5000 })
  }).toPass({ timeout: 30_000 })
}
