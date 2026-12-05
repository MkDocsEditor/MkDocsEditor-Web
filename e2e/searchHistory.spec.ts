import { expect, test } from '@playwright/test'

import { backendRequest, login, testName } from './helpers'

test('a search shows up in the history of the same account on another device', async ({
  page,
  browser,
}, testInfo) => {
  const info = (await (await backendRequest('GET', '/server-info/')).json()) as {
    features?: string[]
  }
  test.skip(!info.features?.includes('search-history'), 'the server keeps no search history')
  const term = testName('Verlauf', testInfo).replace(/\W/g, '')
  const other = await browser.newContext()
  const phone = await other.newPage()
  await login(page)
  await login(phone)

  await page.getByTestId('search-button').click()
  const input = page.getByTestId('search-input').locator('input')
  await input.fill(term)
  await input.press('Enter')

  // the other device was told by the server, and has it when it opens the search
  await phone.getByTestId('search-button').click()
  const recent = phone.getByTestId('search-recent-term')
  await expect(recent.filter({ hasText: term })).toHaveCount(1, { timeout: 15_000 })

  // removed there, it leaves the history here too
  await recent.filter({ hasText: term }).getByTestId('search-recent-remove').click()
  await expect(recent.filter({ hasText: term })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByTestId('search-button').click()
  await expect(page.getByTestId('search-recent-term').filter({ hasText: term })).toHaveCount(0, {
    timeout: 15_000,
  })
  await other.close()
})
