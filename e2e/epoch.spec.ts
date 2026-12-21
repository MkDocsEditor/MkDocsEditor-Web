import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'

import { expect, test } from '@playwright/test'
import type { Browser, TestInfo } from '@playwright/test'

import { backendBinary, createWiki, startBackend, TMP, writeConfig } from './backend'
import type { RunningBackend } from './backend'
import { bearerToken, editorText, forgetBearer, login, typeAt } from './helpers'
import { backendBase, extraBackendPort, USERS } from './ports'
import { setStoredServerHeads, storedCopyText } from './storedCopies'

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
    content: async () =>
      (
        await fetch(`${baseUrl}/document/${docId}/content/`, {
          headers: { Authorization: auth },
        })
      ).text(),
    /** The server loses its state, and the file gets `appended` on disk meanwhile. */
    async loseState(appended: string) {
      await backend.stop()
      // the document state goes, the accounts and sessions (auth.db, auth.key) stay
      const stateDir = path.join(wiki, '.mkdocseditor')
      for (const entry of readdirSync(stateDir)) {
        if (!/^auth\./.test(entry))
          rmSync(path.join(stateDir, entry), { recursive: true, force: true })
      }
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
