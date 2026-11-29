import { expect, test } from '@playwright/test'

import { createDocument, openEditor, testName, userPage } from './helpers'
import { USERS } from './ports'

test('the name at the cursor of another gets short after a while, and full under the mouse', async ({
  browser,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'the same on every screen; no mouse on phones')
  const id = await createDocument(testName('Kurzes Fähnchen', testInfo))
  const bob = await userPage(browser, USERS.bob, testInfo.project.use)
  await openEditor(bob, id)
  await bob.locator('.cm-content').click()
  await bob.keyboard.type('Hallo Welt')
  const alice = await userPage(browser, USERS.alice, testInfo.project.use)
  await openEditor(alice, id)
  const label = alice.locator('.cm-remote-caret-label')
  const name = label.locator('.cm-remote-caret-name')
  await expect(name).toBeVisible()

  // bob writes on: it gets short anyway, the picture or the initials only
  for (let i = 0; i < 8; i++) {
    await bob.keyboard.type(' mehr', { delay: 60 })
    await bob.waitForTimeout(200)
  }
  await expect(name).toBeHidden({ timeout: 5_000 })
  await expect(label).toBeVisible()
  const short = (await label.boundingBox())!
  expect(short.width).toBeLessThan(40)

  // the mouse over it shows the name
  await alice.mouse.move(short.x + short.width / 2, short.y + short.height / 2)
  await expect(name).toBeVisible()
  // and away, short again a while later
  await alice.mouse.move(5, 5)
  await expect(name).toBeHidden({ timeout: 6_000 })
})
