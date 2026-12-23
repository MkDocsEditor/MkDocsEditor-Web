import type { Page, TestInfo } from '@playwright/test'

import { expect, test } from './fixtures'
import {
  createDocument,
  documentContent,
  editorText,
  openEditor,
  testName,
  typeAt,
  userPage,
} from './helpers'
import { USERS } from './ports'
import { damageStoredCopy, storedCopyText } from './storedCopies'
import { blockableDocumentSockets } from './tabs'

const HIDDEN = ' Nur im Browser.'
const UNREADABLE = 'Stored changes not readable'

const state = (page: Page) => page.getByTestId('connection-state')

/** Alice edits a page without a connection and closes it; returns another tab of her browser. */
async function hiddenEdits(
  browser: Parameters<typeof userPage>[0],
  testInfo: TestInfo,
  name: string,
): Promise<{ id: string; page: Page }> {
  const id = await createDocument(testName(name, testInfo))
  const page = await userPage(browser, USERS.alice, testInfo.project.use)
  const sockets = await blockableDocumentSockets(page)
  await openEditor(page, id)
  await typeAt(page, 'end', 'Server.')
  await expect.poll(() => documentContent(id)).toBe('Server.')
  await expect(state(page)).toHaveAttribute('title', 'Saved')
  await sockets.block()
  await expect(state(page)).toHaveAttribute('title', /Offline/)
  await typeAt(page, 'end', HIDDEN)
  await expect.poll(() => storedCopyText(page, id)).toBe(`Server.${HIDDEN}`)
  const next = await page.context().newPage()
  await page.close()
  return { id, page: next }
}

/** Reads of the stored copies fail in `page` until `readableAgain`, as IndexedDB can do. */
async function failReads(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const flags = globalThis as unknown as { failReads: boolean }
    flags.failReads = true
    const get = IDBObjectStore.prototype.get
    IDBObjectStore.prototype.get = function (key) {
      if (flags.failReads && this.name === 'documents')
        throw new DOMException('read failed', 'UnknownError')
      return get.call(this, key)
    }
  })
}

const readableAgain = (page: Page) =>
  page.evaluate(() => {
    ;(globalThis as unknown as { failReads: boolean }).failReads = false
  })

async function edit(page: Page, id: string): Promise<void> {
  await page.goto(`/document/${id}`)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.locator('.cm-content')).toBeVisible({ timeout: 30_000 })
}

test('a damaged copy is kept aside, and the page is stored again', async ({
  browser,
}, testInfo) => {
  test.setTimeout(90_000)
  const { id, page } = await hiddenEdits(browser, testInfo, 'Beschaedigt')
  // from a page of the app's origin that does not hold the copy
  await page.goto('/config.json')
  await damageStoredCopy(page, id)

  await openEditor(page, id)
  await expect(page.getByTestId('session-message')).toContainText('damaged')
  await expect(page.getByTestId('kept-copy')).toHaveCount(1)
  await expect(page.getByTestId('kept-view')).toHaveCount(0)
  await expect(page.getByTestId('kept-download')).toBeVisible()
  await typeAt(page, 'end', ' Weiter.')
  await expect.poll(() => documentContent(id)).toBe('Server. Weiter.')
  await expect.poll(() => storedCopyText(page, id)).toBe('Server. Weiter.')

  // it is still there after a reload, and only told once
  await page.reload()
  await expect(state(page)).toHaveAttribute('title', 'Saved', { timeout: 30_000 })
  await expect(page.getByTestId('kept-copy')).toHaveCount(1)
  await expect(page.getByTestId('session-message')).toHaveCount(0)
})

test('says while stored changes cannot be read, and sends them once they can', async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000)
  const { id, page } = await hiddenEdits(browser, testInfo, 'Unlesbar')
  await failReads(page)
  const sockets = await blockableDocumentSockets(page)
  await edit(page, id)
  await expect(state(page)).toHaveAttribute('title', UNREADABLE, { timeout: 30_000 })
  await expect(page.getByTestId('session-message')).toContainText('cannot read')
  expect(await editorText(page)).toBe('Server.')

  // what is typed meanwhile is stored beside them
  await sockets.block()
  await expect(state(page)).toHaveAttribute('title', /Offline/)
  await typeAt(page, 'start', 'Offline. ')
  await expect(state(page)).toHaveAttribute('title', 'Offline – changes stay here')
  await readableAgain(page)
  await expect.poll(() => storedCopyText(page, id), { timeout: 40_000 }).toContain('Offline. ')
  expect(await storedCopyText(page, id)).toBe(`Offline. Server.${HIDDEN}`)
  await expect.poll(() => storedCopyText(page, id, true)).toBeNull()
  sockets.unblock()
  await expect
    .poll(() => documentContent(id), { timeout: 40_000 })
    .toBe(`Offline. Server.${HIDDEN}`)
  await expect(state(page)).toHaveAttribute('title', 'Saved')
  await expect(page.getByTestId('session-message')).toHaveCount(0)
})

test('takes in what was typed while stored changes could not be read, after the page was closed', async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000)
  const { id, page } = await hiddenEdits(browser, testInfo, 'Daneben')
  await failReads(page)
  const sockets = await blockableDocumentSockets(page)
  await edit(page, id)
  await expect(state(page)).toHaveAttribute('title', UNREADABLE, { timeout: 30_000 })
  await sockets.block()
  await expect(state(page)).toHaveAttribute('title', /Offline/)
  await typeAt(page, 'start', 'Offline. ')
  await expect(state(page)).toHaveAttribute('title', 'Offline – changes stay here')
  await expect.poll(() => storedCopyText(page, id, true)).toBe('Offline. Server.')

  const again = await page.context().newPage()
  await page.close()
  await openEditor(again, id)
  await expect
    .poll(() => documentContent(id), { timeout: 40_000 })
    .toBe(`Offline. Server.${HIDDEN}`)
  await expect.poll(() => storedCopyText(again, id, true)).toBeNull()
  await expect(again.getByTestId('kept-copies')).toHaveCount(0)
})
