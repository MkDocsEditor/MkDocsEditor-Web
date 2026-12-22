import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

import type { Browser, TestInfo } from '@playwright/test'

import { expect, test } from './fixtures'
import { logout } from './accounts'
import { backendBinary, createWiki, startBackend, TMP, writeConfig } from './backend'
import type { RunningBackend } from './backend'
import { bearerToken, editorText, forgetBearer, login, openFiles, typeAt } from './helpers'
import { backendBase, extraBackendPort, USERS } from './ports'
import { setStoredServerHeads, storedCopyText } from './storedCopies'

// a 1x1 PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

/** A backend of its own for one test, which can lose its document state like a crashed server. */
async function epochBackend(name: string) {
  const port = extraBackendPort()
  const workDir = path.join(TMP, name)
  rmSync(workDir, { recursive: true, force: true })
  mkdirSync(workDir, { recursive: true })
  const wiki = path.join(workDir, 'wiki')
  createWiki(wiki)
  const file = path.join(wiki, 'docs', 'index.md')
  const bin = backendBinary()
  const config = writeConfig(bin, workDir, wiki, port)
  let backend: RunningBackend = await startBackend(bin, config, workDir, port)
  const baseUrl = backendBase(port)
  forgetBearer(USERS.alice, baseUrl)
  const auth = `Bearer ${await bearerToken(USERS.alice, baseUrl)}`
  const tree = (await (
    await fetch(`${baseUrl}/section/`, { headers: { Authorization: auth } })
  ).json()) as { documents: { id: string; name: string }[] }
  const docId = tree.documents.find((d) => d.name === 'index')!.id
  return {
    port,
    file,
    docId,
    content: async (id = docId) =>
      (
        await fetch(`${baseUrl}/document/${id}/content/`, {
          headers: { Authorization: auth },
        })
      ).text(),
    /**
     * The server loses its state, and the file gets `appended` on disk meanwhile. The accounts,
     * the sessions and the ids of the items stay. `meanwhile` may write other files.
     */
    async loseState(appended: string, changed = file, meanwhile?: () => void) {
      await backend.stop()
      meanwhile?.()
      // the document state goes; auth.db, auth.key, items.db and items.migrated stay
      const stateDir = path.join(wiki, '.mkdocseditor')
      for (const entry of readdirSync(stateDir)) {
        if (!/^(auth|items)\./.test(entry))
          rmSync(path.join(stateDir, entry), { recursive: true, force: true })
      }
      appendFileSync(changed, appended)
      backend = await startBackend(bin, config, workDir, port)
    },
    /**
     * Only the page `index.md` gets a new epoch, with `appended` in its file: its state is gone.
     * The server still knows the other pages, and which names it gave to new items.
     */
    async loseStateOfPage(appended: string) {
      await backend.stop()
      const documents = path.join(wiki, '.mkdocseditor', 'documents')
      const states = readdirSync(documents).filter((entry) => entry.endsWith('.json'))
      const state = states.find((entry) => {
        const { path: page } = JSON.parse(readFileSync(path.join(documents, entry), 'utf8')) as {
          path: string
        }
        return page === 'index.md'
      })!
      for (const entry of readdirSync(documents))
        if (entry.startsWith(path.basename(state, '.json'))) rmSync(path.join(documents, entry))
      appendFileSync(file, appended)
      backend = await startBackend(bin, config, workDir, port)
    },
    stop: () => backend.stop(),
  }
}

/** A browser context whose app talks to the backend on `port`. */
async function clientOf(browser: Browser, testInfo: TestInfo, port: number) {
  const context = await browser.newContext(testInfo.project.use)
  await context.route('**/config.json', (route) =>
    route.fulfill({ json: { backendUrl: backendBase(port, 'localhost') } }),
  )
  return context
}

/**
 * The server loses its saved Automerge state (new epoch) while a client has unsynced offline
 * edits. Those edits must survive: the client re-applies them onto the new document
 * (docs/sync-protocol.md, "Epochs and offline edits").
 */
test('offline edits survive a server that lost its state (new epoch)', async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000)
  const server = await epochBackend(`epoch-${testInfo.project.name}`)
  try {
    const context = await clientOf(browser, testInfo, server.port)
    const page = await context.newPage()
    await login(page, USERS.alice)
    await page.goto(`/document/${server.docId}`)
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')
    await typeAt(page, 'end', 'Vor dem Absturz.')
    await expect.poll(server.content).toContain('Vor dem Absturz.')

    // offline edit
    await context.setOffline(true)
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', /Offline/, {
      timeout: 20_000,
    })
    await typeAt(page, 'end', ' Offline geschrieben.')

    // the server loses its state, and the file changes on disk meanwhile
    await server.loseState('\nVon Git.\n')

    await context.setOffline(false)
    // the editor shows the offline text before the reconnect, so wait for the merge
    await expect.poll(() => editorText(page), { timeout: 40_000 }).toContain('Von Git.')
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')
    const text = await editorText(page)
    expect(text).toContain('Vor dem Absturz. Offline geschrieben.')
    await expect.poll(server.content).toBe(text)
    // and it reaches the file
    await expect.poll(() => readFileSync(server.file, 'utf8'), { timeout: 10_000 }).toBe(text)
  } finally {
    await server.stop()
  }
})

/**
 * A stored copy whose server heads are lost cannot tell its unsynced edits apart. In a new epoch
 * the server's text wins, the edits are kept aside in the browser, and the user is told.
 */
test('offline edits of a copy without server heads are kept aside in a new epoch, and offered in the page', async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000)
  const server = await epochBackend(`epoch-heads-${testInfo.project.name}`)
  try {
    const context = await clientOf(browser, testInfo, server.port)
    const page = await context.newPage()
    await login(page, USERS.alice)
    await page.goto(`/document/${server.docId}`)
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')

    await context.setOffline(true)
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', /Offline/, {
      timeout: 20_000,
    })
    await typeAt(page, 'end', 'Offline geschrieben.')
    await expect.poll(() => storedCopyText(page, server.docId)).toContain('Offline geschrieben.')
    const offlineText = (await storedCopyText(page, server.docId))!
    await page.close()

    // the heads go from a page of the app's origin that does not hold the copy
    await context.setOffline(false)
    const editor = await context.newPage()
    await editor.goto('/config.json')
    await setStoredServerHeads(editor, server.docId, [])
    await editor.close()

    await server.loseState('\nVon Git.\n')

    const again = await context.newPage()
    await again.goto(`/document/${server.docId}`)
    await again.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(again.getByTestId('session-message')).toContainText('could not be merged', {
      timeout: 40_000,
    })
    await expect.poll(() => editorText(again)).toContain('Von Git.')
    const text = await editorText(again)
    expect(text).not.toContain('Offline geschrieben.')
    await expect.poll(server.content).toBe(text)
    await expect.poll(() => storedCopyText(again, server.docId, true)).toBe(offlineText)

    // the page offers the kept copy: its text, and discarding deletes it
    await expect(again.getByTestId('kept-copy')).toHaveCount(1)
    await again.getByTestId('kept-view').click()
    await expect(again.getByTestId('kept-text')).toHaveText(offlineText)
    await again.keyboard.press('Escape')
    await again.getByTestId('kept-discard').click()
    await again.getByTestId('confirm-button').click()
    await expect(again.getByTestId('kept-copies')).toHaveCount(0)
    await expect.poll(() => storedCopyText(again, server.docId, true)).toBeNull()
  } finally {
    await server.stop()
  }
})

test('a page created offline keeps its kept copies: they are offered in the page, only to its author', async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000)
  const server = await epochBackend(`epoch-local-${testInfo.project.name}`)
  try {
    const context = await clientOf(browser, testInfo, server.port)
    const page = await context.newPage()
    await login(page, USERS.alice)
    await openFiles(page)
    // the app loads the editor in the background, a second after the tree
    await page.waitForTimeout(1_200)
    await page.waitForLoadState('networkidle')
    await context.setOffline(true)
    await page.getByTestId('create-fab').click()
    await page.getByTestId('create-document').click()
    await page.getByTestId('name-input').locator('input').fill('Neu')
    await page.getByTestId('name-confirm').click()
    await expect(page).toHaveURL(/\/document\/[0-9a-f-]{36}/)
    const id = new URL(page.url()).pathname.split('/').pop()!
    await expect(page.getByTestId('connection-state')).toHaveAttribute(
      'title',
      'Not on the server yet',
    )
    await typeAt(page, 'end', 'Vom Zug aus.')
    await context.setOffline(false)
    await expect.poll(() => server.content(id), { timeout: 30_000 }).toContain('Vom Zug aus.')
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')

    // offline again, with edits whose base is lost
    await context.setOffline(true)
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', /Offline/, {
      timeout: 20_000,
    })
    await typeAt(page, 'end', ' Und vom Bahnhof.')
    await expect.poll(() => storedCopyText(page, id)).toContain('Und vom Bahnhof.')
    const offlineText = (await storedCopyText(page, id))!
    await page.close()
    await context.setOffline(false)
    const editor = await context.newPage()
    await editor.goto('/config.json')
    await setStoredServerHeads(editor, id, [])
    await editor.close()
    await server.loseState('\nVon Git.\n', path.join(path.dirname(server.file), 'Neu.md'))

    const again = await context.newPage()
    await again.goto(`/document/${id}`)
    await again.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(again.getByTestId('session-message')).toContainText('could not be merged', {
      timeout: 40_000,
    })
    await expect(again.getByTestId('kept-copy')).toHaveCount(1)
    await again.getByTestId('kept-view').click()
    await expect(again.getByTestId('kept-text')).toHaveText(offlineText)
    expect(await editorText(again)).not.toContain('Und vom Bahnhof.')
    await again.keyboard.press('Escape')

    // another account in the same browser does not see it
    await logout(again)
    await login(again, USERS.bob)
    await again.goto(`/document/${id}`)
    await expect(again.getByTestId('document-title')).toHaveText('Neu')
    await expect(again.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')
    await expect(again.getByTestId('kept-copies')).toHaveCount(0)

    // it is still there for its author, and discarding deletes it
    await logout(again)
    await login(again, USERS.alice)
    await again.goto(`/document/${id}`)
    await expect(again.getByTestId('kept-copy')).toHaveCount(1, { timeout: 30_000 })
    await again.getByTestId('kept-discard').click()
    await again.getByTestId('confirm-button').click()
    await expect(again.getByTestId('kept-copies')).toHaveCount(0)
    await expect.poll(() => storedCopyText(again, id, true)).toBeNull()
  } finally {
    await server.stop()
  }
})

/**
 * The names of a page and a picture added offline are taken when they arrive, so the server gives
 * them others and corrects the links to them. The page with the links has a new epoch by then: its
 * offline text comes from a new actor, which the server has to hear of.
 */
test('links to what was added offline lead to its new name, also in a new epoch', async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000)
  const server = await epochBackend(`epoch-links-${testInfo.project.name}`)
  try {
    const context = await clientOf(browser, testInfo, server.port)
    const page = await context.newPage()
    await login(page, USERS.alice)
    await openFiles(page)
    const openIndex = async () => {
      await page.locator(`main a[href="/document/${server.docId}"]`).first().click()
      await page.getByRole('button', { name: 'Edit', exact: true }).click()
      await expect(page.locator('.cm-content')).toBeVisible({ timeout: 30_000 })
    }
    await openIndex()
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')
    await typeAt(page, 'end', 'Davor.')
    await expect.poll(server.content).toContain('Davor.')
    await context.setOffline(true)
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', /Offline/, {
      timeout: 20_000,
    })

    await page.goBack()
    await page.getByTestId('create-fab').click()
    await page.getByTestId('create-document').click()
    await page.getByTestId('name-input').locator('input').fill('Beete')
    await page.getByTestId('name-confirm').click()
    await expect(page).toHaveURL(/\/document\/[0-9a-f-]{36}/)
    await expect(page.locator('.cm-content')).toBeVisible({ timeout: 30_000 })
    await page.goBack()

    await openIndex()
    await typeAt(page, 'end', ' [Beete](Beete.md) ')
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
    const link = /\((Teller-[0-9a-f]{4})\.png\)/
    await expect.poll(() => editorText(page)).toMatch(link)
    const picture = link.exec(await editorText(page))![1]!
    await expect.poll(() => storedCopyText(page, server.docId)).toContain(picture)
    // older than a moment: links to the new page are looked for
    await page.waitForTimeout(5_000)

    const docs = path.dirname(server.file)
    await server.loseState('\nVon Git.\n', server.file, () => {
      writeFileSync(path.join(docs, 'Beete.md'), 'Von Bob.\n')
      writeFileSync(path.join(docs, `${picture}.png`), 'ein anderes Bild')
    })
    await context.setOffline(false)

    await expect.poll(server.content, { timeout: 40_000 }).toContain('Von Git.')
    await expect.poll(server.content, { timeout: 30_000 }).toContain('[Beete](Beete-2.md)')
    await expect.poll(server.content, { timeout: 30_000 }).toContain(`(${picture}-2.png)`)
    await expect.poll(() => editorText(page)).toBe(await server.content())
    expect(readFileSync(path.join(docs, 'Beete.md'), 'utf8')).toBe('Von Bob.\n')
  } finally {
    await server.stop()
  }
})

/**
 * "Beete" got another name when it arrived, as someone else had taken its name. A link typed later,
 * offline, means the page of the other one: it has to stay, also when a new epoch gives the text a
 * new actor.
 */
test('a link typed after a page got another name stays, also in a new epoch', async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000)
  const server = await epochBackend(`epoch-later-${testInfo.project.name}`)
  try {
    const context = await clientOf(browser, testInfo, server.port)
    const page = await context.newPage()
    await login(page, USERS.alice)
    const openIndex = async () => {
      await page.locator(`main a[href="/document/${server.docId}"]`).first().click()
      await page.getByRole('button', { name: 'Edit', exact: true }).click()
      await expect(page.locator('.cm-content')).toBeVisible({ timeout: 30_000 })
    }
    await openFiles(page)
    await openIndex()
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')
    await context.setOffline(true)
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', /Offline/, {
      timeout: 20_000,
    })
    await page.goBack()
    await page.getByTestId('create-fab').click()
    await page.getByTestId('create-document').click()
    await page.getByTestId('name-input').locator('input').fill('Beete')
    await page.getByTestId('name-confirm').click()
    await expect(page).toHaveURL(/\/document\/[0-9a-f-]{36}/)
    await expect(page.locator('.cm-content')).toBeVisible({ timeout: 30_000 })
    const docs = path.dirname(server.file)
    writeFileSync(path.join(docs, 'Beete.md'), 'Von Bob.\n')
    await context.setOffline(false)
    await expect
      .poll(() => existsSync(path.join(docs, 'Beete-2.md')), { timeout: 30_000 })
      .toBe(true)
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', 'Saved', {
      timeout: 30_000,
    })

    await page.goBack()
    await openIndex()
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', 'Saved')
    await context.setOffline(true)
    await expect(page.getByTestId('connection-state')).toHaveAttribute('title', /Offline/, {
      timeout: 20_000,
    })
    await typeAt(page, 'end', '[Bobs](Beete.md) ')
    await expect.poll(() => storedCopyText(page, server.docId)).toContain('[Bobs](Beete.md)')
    await server.loseStateOfPage('\nVon Git.\n')
    await context.setOffline(false)

    await expect.poll(server.content, { timeout: 40_000 }).toContain('Von Git.')
    await expect.poll(server.content, { timeout: 30_000 }).toContain('[Bobs](Beete')
    // the server would correct it within this time
    await page.waitForTimeout(5_000)
    expect(await server.content()).toContain('[Bobs](Beete.md)')
  } finally {
    await server.stop()
  }
})
