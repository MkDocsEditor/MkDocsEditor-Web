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

test('the tree is compact with a mouse, and its width follows the edge the user drags', async ({
  page,
  isMobile,
}, testInfo) => {
  test.skip(isMobile, 'a phone keeps the large rows and the width of the tree')
  const top = await folder(await rootId(), testName('Baum', testInfo))
  const deep = await folder(await folder(top, 'Haus und Garten'), 'Renovierung Badezimmer 2026')
  const id = await createDocument('Vergleich der Angebote für die Fliesenarbeiten', {
    parent: deep,
    frontMatter: true,
  })
  await page.setViewportSize({ width: 1400, height: 800 })
  await login(page)
  await page.goto(`/document/${id}`)
  const drawer = page.getByTestId('nav-drawer')
  const row = drawer.locator(`[data-item-id="${id}"]`)
  await expect(row).toBeVisible({ timeout: 30_000 })

  // 12 px per level and low rows; the hidden ⋮ takes no width from the name
  const box = (await row.boundingBox())!
  expect(box.height).toBeLessThanOrEqual(36)
  const nameWidth = () =>
    row.locator('.v-list-item-title').evaluate((el) => el.getBoundingClientRect().width)
  expect(await nameWidth()).toBeGreaterThan(150)

  // a cut-off name has its full name and its folders as the tooltip
  await row.hover()
  await expect(row).toHaveAttribute(
    'title',
    `Vergleich der Angebote für die Fliesenarbeiten\n${testName('Baum', testInfo)} › Haus und Garten › Renovierung Badezimmer 2026`,
  )

  // drag the edge: the tree and the name get wider, and stay so after a reload
  const handle = page.getByTestId('panel-resizer')
  const width = async () => (await drawer.boundingBox())!.width
  expect(await width()).toBe(300)
  const edge = (await handle.boundingBox())!
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 200)
  await page.mouse.down()
  await page.mouse.move(edge.x + edge.width / 2 + 60, edge.y + 200, { steps: 4 })
  await page.mouse.move(edge.x + edge.width / 2 + 100, edge.y + 200, { steps: 4 })
  await page.mouse.up()
  await expect.poll(width).toBe(400)
  expect(await nameWidth()).toBeGreaterThan(250)
  await expect(row).toHaveText('Vergleich der Angebote für die Fliesenarbeiten')
  // the page moves aside for the wider tree
  expect(await page.locator('.v-main').evaluate((el) => getComputedStyle(el).paddingLeft)).toBe(
    '400px',
  )
  await page.reload()
  await expect(row).toBeVisible({ timeout: 30_000 })
  await expect.poll(width).toBe(400)

  // the keyboard: arrows move the edge, Home goes to the smallest width
  await handle.focus()
  await page.keyboard.press('ArrowLeft')
  await expect.poll(width).toBe(384)
  await page.keyboard.press('Home')
  await expect.poll(width).toBe(220)

  // a double click goes back to the default
  await handle.dblclick()
  await expect.poll(width).toBe(300)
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
