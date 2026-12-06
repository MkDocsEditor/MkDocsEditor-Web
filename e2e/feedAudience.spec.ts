import { expect, test } from '@playwright/test'

import { backendRequest, createDocument, login, testName, userPage } from './helpers'
import { BACKEND_URL, USERS } from './ports'

async function features(): Promise<string[]> {
  const info = (await (await fetch(`${BACKEND_URL}/server-info/`)).json()) as {
    features?: string[]
  }
  return info.features ?? []
}

test('a folder shows its changes in What’s going on only to the accounts chosen', async ({
  page,
  browser,
  isMobile,
}, testInfo) => {
  test.skip(!(await features()).includes('feed-audience'), 'the backend has no feed audience')
  const root = ((await (await backendRequest('GET', '/section/')).json()) as { id: string }).id
  const name = testName('Nur für Bob', testInfo)
  const created = await backendRequest('POST', '/section/', { parent: root, name })
  const folder = ((await created.json()) as { id: string }).id
  const pageName = testName('Geheimer Plan', testInfo)
  const pageId = await createDocument(pageName, { parent: folder, frontMatter: true })

  // alice, an admin, shows its changes to bob only
  await login(page)
  await page.goto(`/section/${folder}`)
  await page
    .locator('main')
    .getByRole('button', { name: `Actions for ${name}` })
    .click()
  await page.getByTestId('item-feed-audience').click()
  const dialog = page.getByTestId('feed-audience-dialog')
  await expect(dialog).toContainText('Inherited: everyone')
  await dialog.getByRole('radio', { name: 'Only these accounts' }).check()
  await dialog.getByTestId('feed-audience-account').filter({ hasText: 'bob' }).click()
  await dialog.getByTestId('feed-audience-save').click()
  await expect(dialog).toBeHidden()

  // the header of the folder says it, and opens the dialog again
  const header = page.locator('main').getByTestId('feed-audience-indicator')
  await expect(header).toContainText(/Changes shown in What’s going on: only .*bob/i)
  await page.screenshot({ path: test.info().outputPath('folder.png') })
  await header.click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()

  // its card in the folder above, as text too (no hover on a phone)
  await page.goto(`/section/${root}`)
  const card = page.getByTestId('entry-section').filter({ hasText: name })
  await expect(card.getByTestId('entry-feed-audience')).toContainText(/only .*bob/i)
  await expect(card.getByTestId('feed-audience-badge')).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('cards.png') })

  // a page in it: quietly, an icon whose tap tells
  await page.goto(`/document/${pageId}`)
  await page.getByTestId('feed-audience-indicator').click()
  await expect(page.getByTestId('feed-audience-hint')).toContainText('stays visible and searchable')
  await page.screenshot({ path: test.info().outputPath('page.png') })
  await page.keyboard.press('Escape')

  // the tree marks the folder
  if (!isMobile) {
    const marker = page
      .getByTestId('nav-drawer')
      .locator(`[data-item-id="${folder}"]`)
      .getByTestId('feed-audience-badge')
    await expect(marker).toBeVisible()
    await expect(marker).toHaveAttribute('title', /only .*bob/i)
  }

  // alice no longer sees the page in all activity, unless she asks for the hidden folders
  await page.goto('/activity')
  await expect(page.getByTestId('activity-title')).toBeVisible()
  const entry = page.getByTestId('feed-entry').filter({ hasText: pageName })
  await expect(page.getByTestId('activity-show-hidden')).toBeVisible()
  await expect(entry).toHaveCount(0)
  await page.getByTestId('activity-show-hidden').locator('input').check()
  await expect(entry.first()).toBeVisible()
  await expect(entry.first()).toHaveClass(/feed-entry--hidden/)

  // bob sees it in What's going on
  const bob = await userPage(browser, USERS.bob, testInfo.project.use)
  const forBob = bob.getByTestId('feed').getByTestId('feed-entry').filter({ hasText: pageName })
  await expect(async () => {
    await bob.reload()
    await expect(forBob.first()).toBeVisible({ timeout: 2000 })
  }).toPass({ timeout: 30_000 })
})
