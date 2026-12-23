import type { Page } from '@playwright/test'

import { expect, test } from './fixtures'
import { createAccount, logout, uniqueUsername } from './accounts'
import {
  backendRequest,
  createDocument,
  documentContent,
  editorText,
  login,
  openEditor,
  testName,
  typeAt,
  userPage,
} from './helpers'
import { USERS } from './ports'
import { readStoredCopy, restoreStoredCopy, storedCopyText } from './storedCopies'
import { dropDocumentSocket, installBackgroundTab, setBackground, trackSockets } from './tabs'

test.describe('a tab in the background', () => {
  test('stays connected and receives edits right away', async ({ browser }, testInfo) => {
    test.setTimeout(120_000)
    const id = await createDocument(testName('Hintergrund', testInfo))
    const alice = await userPage(browser, USERS.alice, testInfo.project.use)
    const bob = await userPage(browser, USERS.bob, testInfo.project.use)
    await installBackgroundTab(alice, 60_000)
    // the document socket and the events socket of the file browser
    const closed: string[] = []
    alice.on('websocket', (ws) => ws.on('close', () => closed.push(ws.url())))
    await openEditor(alice, id)
    await openEditor(bob, id)
    await setBackground(alice, true)

    // long enough for the server's 15 s timeout without heartbeats
    await new Promise((r) => setTimeout(r, 20_000))
    await typeAt(bob, 'end', 'Von Bob.')
    await expect.poll(() => editorText(alice), { timeout: 5_000 }).toBe('Von Bob.')
    expect(closed).toEqual([])
  })
})

test.describe('a frozen tab', () => {
  test('catches up when it thaws', async ({ browser }, testInfo) => {
    test.setTimeout(90_000)
    const id = await createDocument(testName('Eingefroren', testInfo))
    const alice = await userPage(browser, USERS.alice, testInfo.project.use)
    const bob = await userPage(browser, USERS.bob, testInfo.project.use)
    await openEditor(alice, id)
    await openEditor(bob, id)

    // a real freeze: no script runs, and the server times the connection out after 15 s
    const cdp = await alice.context().newCDPSession(alice)
    await cdp.send('Page.setWebLifecycleState', { state: 'frozen' })
    await new Promise((r) => setTimeout(r, 18_000))
    await typeAt(bob, 'end', 'Waehrenddessen.')
    await expect.poll(() => documentContent(id)).toBe('Waehrenddessen.')
    await cdp.send('Page.setWebLifecycleState', { state: 'active' })

    await expect.poll(() => editorText(alice), { timeout: 5_000 }).toBe('Waehrenddessen.')
    await typeAt(alice, 'end', ' Aufgetaut.')
    await expect.poll(() => documentContent(id)).toBe('Waehrenddessen. Aufgetaut.')
  })
})

test.describe('two tabs with the same page, offline', () => {
  test('keep the text of both when they are closed', async ({ browser }, testInfo) => {
    test.setTimeout(120_000)
    const id = await createDocument(testName('Beide Reiter', testInfo))
    const first = await userPage(browser, USERS.alice, testInfo.project.use)
    await openEditor(first, id)
    await typeAt(first, 'end', 'Server.')
    await expect.poll(() => documentContent(id)).toBe('Server.')
    const context = first.context()
    const second = await context.newPage()
    await openEditor(second, id)
    await expect.poll(() => editorText(second)).toBe('Server.')

    await context.setOffline(true)
    for (const [tab, text] of [
      [first, ' Eins.'],
      [second, ' Zwei.'],
    ] as const) {
      const state = tab.getByTestId('connection-state')
      await expect(state).toHaveAttribute('title', /Offline/, { timeout: 30_000 })
      await typeAt(tab, 'end', text)
      await expect(state).toHaveAttribute('title', 'Offline – changes stay here')
    }
    const third = await context.newPage()
    await second.close()
    await first.close()

    await context.setOffline(false)
    await openEditor(third, id)
    await expect
      .poll(() => documentContent(id), { timeout: 30_000 })
      .toMatch(/^Server\.( Eins\. Zwei\.| Zwei\. Eins\.)$/)
    await expect(third.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')
    await expect(third.getByTestId('kept-copies')).toHaveCount(0)
  })
})

test.describe('"Kept copies"', () => {
  test('leaves out what another tab still has, or the page takes in', async ({
    browser,
  }, testInfo) => {
    test.setTimeout(120_000)
    const id = await createDocument(testName('Banner', testInfo))
    const first = await userPage(browser, USERS.alice, testInfo.project.use)
    await openEditor(first, id)
    await typeAt(first, 'end', 'Server.')
    await expect.poll(() => documentContent(id)).toBe('Server.')
    const context = first.context()
    /** Opens the page from the list of files, which works without the server too. */
    const openFromList = (tab: Page) =>
      tab.locator(`main a[href="/document/${id}"]`).first().click()
    const [second, third] = [await context.newPage(), await context.newPage()]
    for (const tab of [second, third]) await tab.goto('/files')
    await openFromList(second)
    await second.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect.poll(() => editorText(second)).toBe('Server.')

    await context.setOffline(true)
    const state = second.getByTestId('connection-state')
    await expect(state).toHaveAttribute('title', /Offline/, { timeout: 30_000 })
    await typeAt(second, 'end', ' Zwei.')
    await expect(state).toHaveAttribute('title', 'Offline – changes stay here')
    await openFromList(third)
    await expect(third.getByTestId('connection-state')).toBeVisible()
    await expect(third.getByTestId('kept-copies')).toHaveCount(0)

    // the first tab takes it in, also without the server
    await second.goBack()
    await openFromList(second)
    await expect.poll(() => editorText(first)).toBe('Server. Zwei.')
    await expect(second.getByTestId('kept-copies')).toHaveCount(0)
    await context.setOffline(false)
    await expect.poll(() => documentContent(id), { timeout: 30_000 }).toBe('Server. Zwei.')
    await expect(first.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')
    for (const tab of [first, second, third])
      await expect(tab.getByTestId('kept-copies')).toHaveCount(0)
  })
})

test.describe('a stored copy without the last edits the server got', () => {
  test('sends what was typed into it since', async ({ browser }, testInfo) => {
    const id = await createDocument(testName('Abgestuerzt', testInfo))
    const page = await userPage(browser, USERS.alice, testInfo.project.use)
    await openEditor(page, id)
    await typeAt(page, 'end', 'Server.')
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')
    await expect.poll(() => storedCopyText(page, id)).toBe('Server.')
    const earlier = (await readStoredCopy(page, id))!
    await typeAt(page, 'end', ' Gesendet.')
    await expect.poll(() => documentContent(id)).toBe('Server. Gesendet.')
    await expect.poll(() => storedCopyText(page, id)).toBe('Server. Gesendet.')

    const next = await page.context().newPage()
    await page.close()
    await next.goto('/')
    await restoreStoredCopy(next, id, earlier, 'Offline. ')
    await openEditor(next, id)
    await expect.poll(() => documentContent(id)).toBe('Offline. Server. Gesendet.')
    await expect.poll(() => editorText(next)).toBe('Offline. Server. Gesendet.')
    await expect(next.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')
    await expect(next.getByTestId('kept-copies')).toHaveCount(0)
  })
})

test.describe('after losing the connection', () => {
  test('typing reconnects although the ticket request hangs', async ({ browser }, testInfo) => {
    const id = await createDocument(testName('Haengt', testInfo))
    const alice = await userPage(browser, USERS.alice, testInfo.project.use)
    await trackSockets(alice)
    await openEditor(alice, id)

    // the first request after the loss never gets an answer, like one on a dead connection
    let hanging = 0
    await alice.route('**/auth/ws-ticket/', async (route) => {
      if (hanging++ === 0) return
      await route.continue()
    })
    await dropDocumentSocket(alice)
    await expect(alice.getByTestId('connection-state')).toHaveAttribute('title', /Offline/)
    await expect.poll(() => hanging).toBe(1)
    // it has been hanging for a while when the user comes back
    await new Promise((r) => setTimeout(r, 5_200))

    await typeAt(alice, 'end', 'Getippt.')
    // well before the connect timeout of 10 s
    await expect.poll(() => hanging, { timeout: 2_000 }).toBe(2)
    await expect(alice.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')
    await expect.poll(() => documentContent(id)).toBe('Getippt.')
  })
})

test.describe('what the server says at a reconnect', () => {
  test('a changed role applies without a reload', async ({ browser }, testInfo) => {
    const username = uniqueUsername('rolle', testInfo)
    const user = await createAccount(username)
    const users = (await (await backendRequest('GET', '/admin/users/')).json()) as {
      id: string
      username: string
    }[]
    const userId = users.find((u) => u.username === username)!.id
    const setRole = async (role: string) => {
      const answer = await backendRequest('PATCH', `/admin/users/${userId}/`, { role })
      expect(answer.ok, await answer.clone().text()).toBe(true)
    }

    const id = await createDocument(testName('Rolle', testInfo))
    const page = await userPage(browser, user, testInfo.project.use)
    await openEditor(page, id)

    await setRole('reader')
    await expect(page.getByTestId('session-message')).toContainText('only read')
    await expect(page.locator('.cm-content')).toHaveAttribute('contenteditable', 'false')
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')

    await setRole('editor')
    await expect(page.locator('.cm-content')).toHaveAttribute('contenteditable', 'true')
    await expect(page.getByTestId('session-message')).toHaveCount(0)
    await typeAt(page, 'end', 'Wieder Editor.')
    await expect.poll(() => documentContent(id)).toBe('Wieder Editor.')
  })

  test('another user can open a page in the same browser', async ({ browser }, testInfo) => {
    const id = await createDocument(testName('Zwei Konten', testInfo))
    const page = await userPage(browser, USERS.alice, testInfo.project.use)
    await openEditor(page, id)
    await typeAt(page, 'end', 'Von Alice.')
    await expect.poll(() => documentContent(id)).toBe('Von Alice.')
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')
    await logout(page)

    await login(page, USERS.bob)
    await openEditor(page, id)
    await typeAt(page, 'end', ' Von Bob.')
    await expect.poll(() => documentContent(id)).toBe('Von Alice. Von Bob.')
  })

  test('a session that ends while editing leads to the login', async ({ browser }, testInfo) => {
    const username = uniqueUsername('gesperrt', testInfo)
    const user = await createAccount(username)
    const users = (await (await backendRequest('GET', '/admin/users/')).json()) as {
      id: string
      username: string
    }[]
    const userId = users.find((u) => u.username === username)!.id
    const id = await createDocument(testName('Sitzung', testInfo))
    const page = await userPage(browser, user, testInfo.project.use)
    await openEditor(page, id)

    const answer = await backendRequest('PATCH', `/admin/users/${userId}/`, { status: 'disabled' })
    expect(answer.ok).toBe(true)
    await expect(page).toHaveURL(/\/login/, { timeout: 15_000 })
  })

  test('a page deleted while away is reported as deleted', async ({ browser }, testInfo) => {
    const id = await createDocument(testName('Geloescht', testInfo))
    const page = await userPage(browser, USERS.alice, testInfo.project.use)
    await openEditor(page, id)
    await typeAt(page, 'end', 'Text.')
    await expect.poll(() => documentContent(id)).toBe('Text.')

    await page.context().setOffline(true)
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', /Offline/, {
      timeout: 20_000,
    })
    expect((await backendRequest('DELETE', `/document/${id}/?force=true`)).ok).toBe(true)
    await page.context().setOffline(false)

    await expect(page.getByTestId('session-message')).toContainText('deleted', { timeout: 20_000 })
    await expect.poll(() => editorText(page)).toBe('Text.')
  })
})
