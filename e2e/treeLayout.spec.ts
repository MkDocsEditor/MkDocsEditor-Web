import { expect, test } from '@playwright/test'

import { backendRequest, createDocument, login, testName, uploadResource } from './helpers'

async function folder(parent: string, name: string): Promise<string> {
  const response = await backendRequest('POST', '/section/', { parent, name })
  expect(response.ok).toBe(true)
  return ((await response.json()) as { id: string }).id
}

async function rootId(): Promise<string> {
  return ((await (await backendRequest('GET', '/section/')).json()) as { id: string }).id
}

test('with a mouse the tree is compact and as wide as its open rows need', async ({
  page,
  isMobile,
}, testInfo) => {
  test.skip(isMobile, 'a phone keeps the large rows and the width of the tree')
  const top = await folder(await rootId(), testName('Baum', testInfo))
  const house = await folder(top, 'Haus und Garten')
  const deep = await folder(house, 'Renovierung Badezimmer 2026')
  const id = await createDocument('Vergleich der Angebote für die Fliesenarbeiten', {
    parent: deep,
    frontMatter: true,
  })
  await page.setViewportSize({ width: 1400, height: 800 })
  await login(page)
  await page.goto(`/document/${id}`)
  const drawer = page.getByTestId('nav-drawer')
  const scroller = drawer.locator('.v-navigation-drawer__content')
  const row = drawer.locator(`[data-item-id="${id}"]`)
  await expect(row).toBeVisible({ timeout: 30_000 })
  const width = async () => (await drawer.boundingBox())!.width
  const nameEnd = (locator = row) =>
    locator.locator('.v-list-item-title').evaluate((el) => el.getBoundingClientRect().right)

  // low rows, and the tree grows until the deepest name fits, without an ellipsis
  expect((await row.boundingBox())!.height).toBeLessThanOrEqual(36)
  await expect.poll(width).toBeGreaterThan(300)
  await expect.poll(async () => (await nameEnd()) <= (await drawer.boundingBox())!.width).toBe(true)
  // the page moves aside for it
  const wide = await width()
  expect(
    await page.locator('.v-main').evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft)),
  ).toBeCloseTo(wide, 0)

  // closing the folder makes it narrower, opening it again (its folders still open) wider
  const toggle = drawer
    .locator(`[data-item-id="${house}"]`)
    .getByRole('button', { name: 'Collapse' })
  await toggle.click()
  await expect.poll(width).toBeLessThan(wide)
  await drawer.locator(`[data-item-id="${house}"]`).getByRole('button', { name: 'Expand' }).click()
  await expect.poll(width).toBe(wide)
  await expect(row).toBeVisible()

  // a name too long for 40 % of the window: the tree stops there and scrolls sideways
  const long = `${'Ein sehr langer Name einer Seite, '.repeat(4)}Ende`
  const longId = await createDocument(long, { parent: deep, frontMatter: true })
  const longRow = drawer.locator(`[data-item-id="${longId}"]`)
  await expect(longRow).toBeVisible()
  await expect.poll(width).toBe(560)
  await expect.poll(() => scroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)

  // its ⋮ stays at the visible edge, and the tooltip has the whole name and its folders
  await longRow.hover()
  const actions = longRow.locator('.nav-tree__actions')
  await expect(actions).toBeVisible()
  const button = (await actions.boundingBox())!
  expect(button.width).toBeGreaterThan(16)
  expect(button.x + button.width).toBeLessThanOrEqual(560)
  await expect(longRow).toHaveAttribute(
    'title',
    `${long}\n${testName('Baum', testInfo)} › Haus und Garten › Renovierung Badezimmer 2026`,
  )
})

test('the path above a page, folder or file ends with the item itself', async ({
  page,
  isMobile,
}, testInfo) => {
  const name = testName('Pfad', testInfo)
  const top = await folder(await rootId(), name)
  const sub = await folder(top, 'Unterordner')
  const doc = await createDocument('Eine Seite', { parent: sub, frontMatter: true })
  const file = await uploadResource(sub, 'liste.txt', 'Milch\n', 'text/plain')
  await login(page)
  const crumbs = page.locator('.v-breadcrumbs-item')

  await page.goto(`/section/${sub}`)
  await expect(crumbs).toHaveText(['Wiki', name, 'Unterordner'], { timeout: 30_000 })
  await expect(crumbs.last()).toHaveCSS('opacity', '1')

  await page.goto(`/resource/${file.id}`)
  await expect(crumbs).toHaveText(['Wiki', name, 'Unterordner', 'liste.txt'], {
    timeout: 30_000,
  })

  // a page on a phone has no path above it, only its title
  if (isMobile) return
  await page.goto(`/document/${doc}`)
  await expect(crumbs).toHaveText(['Wiki', name, 'Unterordner', 'Eine Seite'], {
    timeout: 30_000,
  })
})
