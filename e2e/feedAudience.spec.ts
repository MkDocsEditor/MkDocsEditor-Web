import { expect, test } from '@playwright/test'
import type { Locator } from '@playwright/test'

import { backendRequest, createDocument, login, testName, userPage } from './helpers'
import { BACKEND_URL, USERS } from './ports'

/** Waits until the overlay of `locator` has finished its transition, for a screenshot. */
async function settled(locator: Locator): Promise<void> {
  await locator.evaluate(async (el) => {
    const overlay = el.closest('.v-overlay__content') ?? el
    const finite = overlay
      .getAnimations({ subtree: true })
      .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
    await Promise.all(finite.map((a) => a.finished))
  })
}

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

  // alice, an admin, shows its changes to bob only: each tap saves
  await login(page)
  await page.goto(`/section/${folder}`)
  await page
    .locator('main')
    .getByRole('button', { name: `Actions for ${name}` })
    .click()
  await page.getByTestId('item-feed-audience').click()
  const sheet = page.getByTestId('feed-audience-sheet')
  await expect(sheet.getByTestId('feed-audience-inherited')).toHaveText('From the wiki: everyone')
  await sheet.getByTestId('feed-audience-people').click()
  const chip = (who: RegExp) => sheet.getByTestId('feed-audience-account').filter({ hasText: who })
  // it starts with alice herself
  await expect(chip(/alice/i)).toHaveAttribute('aria-pressed', 'true')
  await chip(/bob/i).click()
  await expect(chip(/bob/i)).toHaveAttribute('aria-pressed', 'true')
  await chip(/alice/i).click()
  await expect(chip(/alice/i)).toHaveAttribute('aria-pressed', 'false')
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()

  // the header of the folder shows the people, and opens the choice at them
  const header = page.locator('main').getByTestId('feed-audience-indicator')
  await expect(header).toContainText(/Activity shown to.*bob/i)
  await page.screenshot({ path: test.info().outputPath('folder.png') })
  await header.click()
  const popover = page.getByTestId('feed-audience-hint')
  await expect(popover.getByTestId('feed-audience-people')).toHaveClass(/v-btn--active/)
  await expect(popover).toBeInViewport({ ratio: 1 })
  await settled(popover)
  await page.screenshot({ path: test.info().outputPath('folder-popover.png') })
  await page.keyboard.press('Escape')
  await expect(popover).toBeHidden()

  // its card in the folder above, where it is set
  await page.goto(`/section/${root}`)
  const card = page.getByTestId('entry-section').filter({ hasText: name })
  await expect(card.getByTestId('feed-audience-indicator')).toHaveAttribute('title', /bob/i)
  await page.screenshot({ path: test.info().outputPath('cards.png') })

  // a page in it inherits: its bar shows the people, a tap says from where
  await page.goto(`/document/${pageId}`)
  const bar = page.getByTestId('feed-audience-indicator')
  await expect(bar).toHaveAttribute('title', new RegExp(`bob.*from ${name}`, 'i'))
  await bar.click()
  await expect(popover).toContainText('Pages stay readable and searchable for all.')
  await expect(popover).toBeInViewport({ ratio: 1 })
  await settled(popover)
  await page.screenshot({ path: test.info().outputPath('page.png') })
  await page.keyboard.press('Escape')

  // the tree marks the folder with the setting only, not the page that inherits it
  if (!isMobile) {
    const tree = page.getByTestId('nav-drawer')
    const marker = tree.locator(`[data-item-id="${folder}"]`).getByTestId('feed-audience-mark')
    await expect(marker).toHaveAttribute('title', /bob/i)
    await expect(
      tree.locator(`[data-item-id="${pageId}"]`).getByTestId('feed-audience-mark'),
    ).toHaveCount(0)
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

test('a page shows its changes to nobody, by its own setting, and inherits again', async ({
  page,
  isMobile,
}, testInfo) => {
  test.skip(
    !(await features()).includes('feed-audience-documents'),
    'the backend has no page audiences',
  )
  const pageName = testName('Überraschung', testInfo)
  const pageId = await createDocument(pageName, { frontMatter: true })

  await login(page)
  await page.goto(`/document/${pageId}`)
  const bar = page.getByTestId('feed-audience-indicator')
  // shown to everyone: nothing to see
  await expect(page.getByTestId('document-title')).toBeVisible()
  await expect(bar).toHaveCount(0)

  await page.getByRole('button', { name: 'More' }).click()
  await page.getByTestId('item-feed-audience').click()
  const sheet = page.getByTestId('feed-audience-sheet')
  await expect(sheet).toContainText(pageName)
  await sheet.getByTestId('feed-audience-people').click()
  const alice = sheet.getByTestId('feed-audience-account').filter({ hasText: /alice/i })
  await expect(alice).toHaveAttribute('aria-pressed', 'true')
  // the last one off: nobody
  await alice.click()
  await expect(sheet.getByTestId('feed-audience-nobody-text')).toHaveText(
    'Nobody sees the activity.',
  )
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()

  await expect(bar).toHaveAttribute('title', 'Activity shown to nobody')
  await expect(bar.getByTestId('feed-audience-nobody')).toBeVisible()
  // in the bar only the avatars: the words are in the popover
  await expect(bar).not.toContainText('Activity shown to')
  if (!isMobile) {
    await expect(
      page
        .getByTestId('nav-drawer')
        .locator(`[data-item-id="${pageId}"]`)
        .getByTestId('feed-audience-mark'),
    ).toHaveAttribute('title', 'Activity shown to nobody')
  }

  // the setting survives a reload: it is the server's
  await page.reload()
  await expect(bar).toHaveAttribute('title', 'Activity shown to nobody')
  await page.screenshot({ path: test.info().outputPath('page-nobody.png') })

  // inherit again: shown to everyone, nothing to see
  await bar.click()
  const popover = page.getByTestId('feed-audience-hint')
  await popover.getByTestId('feed-audience-inherit').click()
  // the popover stays open for more taps; closed, nothing is left to show
  await expect(popover.getByTestId('feed-audience-inherit')).toHaveClass(/v-btn--active/)
  await page.keyboard.press('Escape')
  await expect(bar).toHaveCount(0)
})
