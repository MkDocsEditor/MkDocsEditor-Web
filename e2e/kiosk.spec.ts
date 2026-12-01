import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

import {
  confirmIfAsked,
  createAccount,
  devicePage,
  settingsSection,
  uniqueUsername,
} from './accounts'
import { backendRequest } from './helpers'
import { BACKEND_URL } from './ports'

async function requireKioskSwitch(): Promise<void> {
  const info = (await (await fetch(`${BACKEND_URL}/server-info/`)).json()) as {
    features?: string[]
  }
  test.skip(!info.features?.includes('kiosk-switch'), 'the backend has no kiosk switch')
}

/** Draws a pattern with the mouse, from dot to dot. */
async function drawPattern(page: Page, dots: number[]): Promise<void> {
  const pad = page.getByTestId('pattern-pad').last()
  await expect(pad).toBeVisible()
  const centerOf = async (dot: number) => {
    const box = (await pad.getByTestId(`pattern-dot-${dot}`).boundingBox())!
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  }
  const first = await centerOf(dots[0]!)
  await page.mouse.move(first.x, first.y)
  await page.mouse.down()
  for (const dot of dots.slice(1)) {
    const at = await centerOf(dot)
    await page.mouse.move(at.x, at.y, { steps: 6 })
  }
  await page.mouse.up()
}

const PATTERN = [0, 3, 4, 5, 8]

test('a family member switches a kiosk screen to themselves with their pattern', async ({
  browser,
}, testInfo) => {
  await requireKioskSwitch()
  test.setTimeout(120_000)
  const kiosk = await createAccount(uniqueUsername('kiosk', testInfo), 'reader')
  const member = await createAccount(uniqueUsername('gerda', testInfo), 'editor')
  const users = (await (await backendRequest('GET', '/admin/users/')).json()) as {
    id: string
    username: string
  }[]
  const kioskId = users.find((u) => u.username === kiosk.username)!.id
  const marked = await backendRequest('PATCH', `/admin/users/${kioskId}/`, { kiosk: true })
  expect(marked.ok, await marked.clone().text()).toBe(true)

  // the family member sets a pattern on their own device, drawn twice
  const own = await devicePage(browser, testInfo, member)
  await own.goto('/settings/security')
  await settingsSection(own, 'security')
  await own.getByTestId('kiosk-pattern-set').click()
  await drawPattern(own, [0, 1])
  await expect(own.getByTestId('kiosk-pattern-message')).toContainText('at least 4 dots')
  await drawPattern(own, PATTERN)
  await drawPattern(own, PATTERN)
  await confirmIfAsked(own, own.getByText('Kiosk pattern saved'), member.password)
  await expect(own.getByTestId('kiosk-pattern-state')).toHaveText('A pattern is set.')

  // the kiosk screen: no sign-out, a switch button
  const screen = await devicePage(browser, testInfo, kiosk)
  await screen.getByTestId('account-menu').click()
  await expect(screen.getByTestId('menu-settings')).toBeVisible()
  await expect(screen.getByTestId('menu-logout')).toHaveCount(0)
  await screen.keyboard.press('Escape')

  // a wrong pattern says how many tries are left
  await screen.getByTestId('kiosk-switch').click()
  const dialog = screen.getByTestId('kiosk-switch-dialog')
  await dialog.getByRole('button', { name: member.username }).click()
  await drawPattern(screen, [2, 1, 0, 3])
  await expect(dialog.getByTestId('kiosk-switch-message')).toContainText('tries left')

  // the right one: the screen is theirs, shown plainly, with no account settings
  await drawPattern(screen, PATTERN)
  const acting = screen.getByTestId('kiosk-acting')
  await expect(acting).toContainText(member.username, { timeout: 15_000 })
  await expect(screen.getByTestId('account-menu')).toHaveCount(0)

  // a reload goes back to the kiosk
  await screen.reload()
  await expect(screen.getByTestId('kiosk-switch')).toBeVisible()
  await expect(acting).toHaveCount(0)

  // and so does "Back to the kiosk"
  await screen.getByTestId('kiosk-switch').click()
  await dialog.getByRole('button', { name: member.username }).click()
  await drawPattern(screen, PATTERN)
  await expect(acting).toBeVisible({ timeout: 15_000 })
  await acting.click()
  await screen.getByTestId('kiosk-return').click()
  await expect(screen.getByTestId('kiosk-switch')).toBeVisible({ timeout: 15_000 })
})
