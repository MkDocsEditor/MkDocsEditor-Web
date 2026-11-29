import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'

import { createDocument, login, testName } from './helpers'

// Vuetify's mobile breakpoint is 1280 px: below it the sidebars cover the page
const WIDE = { width: 1400, height: 800 }
const NARROW = { width: 900, height: 800 }

async function expectOpen(drawer: Locator, open: boolean): Promise<void> {
  if (open) await expect(drawer).toHaveClass(/v-navigation-drawer--active/)
  else await expect(drawer).not.toHaveClass(/v-navigation-drawer--active/)
}

async function openPage(page: Page, id: string): Promise<{ tree: Locator; files: Locator }> {
  await page.goto(`/document/${id}`)
  await expect(page.getByTestId('toggle-files')).toBeVisible({ timeout: 30_000 })
  return { tree: page.getByTestId('nav-drawer'), files: page.getByTestId('files-drawer') }
}

test('a sidebar the user opened or closed keeps it when the window changes width', async ({
  page,
  isMobile,
}, testInfo) => {
  test.skip(isMobile, 'a phone does not change its width')
  const id = await createDocument(testName('Seitenleisten', testInfo))
  await page.setViewportSize(WIDE)
  await login(page)
  const { tree, files } = await openPage(page, id)

  // untouched, they follow the width
  await expectOpen(tree, true)
  await expectOpen(files, false)
  await page.setViewportSize(NARROW)
  await expectOpen(tree, false)
  await page.setViewportSize(WIDE)
  await expectOpen(tree, true)

  // the tree closed by hand stays closed on a wide window
  await page.getByRole('button', { name: 'Menu' }).click()
  await expectOpen(tree, false)
  await page.setViewportSize(NARROW)
  await page.setViewportSize(WIDE)
  await expectOpen(tree, false)

  // the files opened on a narrow window stay open when it gets wide, and the tree stays closed
  await page.setViewportSize(NARROW)
  await page.getByTestId('toggle-files').click()
  await expectOpen(files, true)
  await page.setViewportSize(WIDE)
  await expectOpen(files, true)
  await expectOpen(tree, false)

  // both choices survive a reload
  await page.reload()
  await expect(page.getByTestId('toggle-files')).toBeVisible({ timeout: 30_000 })
  await expectOpen(files, true)
  await expectOpen(tree, false)

  // reset in the settings: they follow the width again
  await page.goto('/settings/appearance')
  await page.getByTestId('setting-reset-sidebars').click()
  await expect(page.getByTestId('setting-reset-sidebars')).toBeDisabled()
  await openPage(page, id)
  await expectOpen(tree, true)
  await expectOpen(files, false)
})
