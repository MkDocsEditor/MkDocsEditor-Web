import { expect, test } from '@playwright/test'

import { backendRequest, createDocument, login, testName } from './helpers'

/** Writes the text of a page over REST. */
async function writePage(id: string, content: string): Promise<void> {
  const current = await backendRequest('GET', `/document/${id}/content/`)
  const revision = current.headers.get('etag')?.replace(/"/g, '')
  const written = await backendRequest('PUT', `/document/${id}/content/`, {
    content,
    baseRevision: revision,
  })
  expect(written.ok, await written.clone().text()).toBe(true)
}

test('the preview renders the Markdown extensions of the wiki', async ({ page }, testInfo) => {
  const id = await createDocument(testName('Erweiterungen', testInfo))
  const filler = Array.from({ length: 80 }, (_, i) => `Zeile ${i + 1}`).join('\n\n')
  await writePage(
    id,
    [
      '[Zum Ende](#ende)',
      '',
      '| Was | Wie |',
      '|-----|-----|',
      '| Eintritt | {==nothing to pay at the door==} |',
      '| Farbe | <span style="color: #81c784">grün</span> |',
      '',
      '!!! todo',
      '    - [ ] offen',
      '',
      '??? info "Mehr"',
      '    versteckt',
      '',
      '```{.python title="start.py"}',
      'print(1)',
      '```',
      '',
      filler,
      '',
      '## Ende',
      '',
      'H~2~O (c) 1st',
    ].join('\n'),
  )
  await login(page)
  await page.goto(`/document/${id}`)
  const preview = page.getByTestId('markdown-preview')

  const cell = preview.locator('td').filter({ hasText: 'nothing to pay' })
  await expect(cell).toHaveText('nothing to pay at the door')
  await expect(cell.locator('mark')).toHaveText('nothing to pay at the door')
  await expect(preview.locator('td span')).toHaveCSS('color', 'rgb(129, 199, 132)')
  await expect(preview.locator('.admonition.todo input[type="checkbox"]')).not.toBeChecked()
  await expect(preview.locator('details.admonition.info')).not.toHaveAttribute('open')
  await expect(preview.locator('.highlight .filename')).toHaveText('start.py')
  await expect(preview.locator('.highlight .linenos')).toHaveText('1')
  await expect(preview).toContainText('H2O © 1st')

  // an anchor link scrolls the preview to the heading, the page stays the same
  const url = page.url()
  const heading = preview.locator('h2#ende')
  await expect(heading).not.toBeInViewport()
  await preview.getByRole('link', { name: 'Zum Ende' }).click()
  await expect(heading).toBeInViewport()
  expect(page.url()).toBe(url)
})
