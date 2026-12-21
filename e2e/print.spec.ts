import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { expect, test } from '@playwright/test'
import type { BrowserContext, Page } from '@playwright/test'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'

import { backendRequest, createDocument, login, testName, uploadResource } from './helpers'

/** The shared print fixture (`docs/pdf.md` of the backend, section 10). */
const FIXTURE = path.join(import.meta.dirname, '../src/test/data/print')
const fixture = (name: string) => readFileSync(path.join(FIXTURE, name))

/** A text piece of the PDF with where it is, in points from the bottom left of its page. */
interface Piece {
  page: number
  text: string
  x: number
  y: number
  right: number
}

async function readPdf(bytes: Uint8Array) {
  const pdf = await getDocument({ data: bytes, useSystemFonts: false }).promise
  const pieces: Piece[] = []
  const widths: number[] = []
  /** The links of each page: inside the document (`dest`) or out of it (`url`). */
  const links: { page: number; inside: boolean; url?: string }[] = []
  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number)
    widths.push(page.view[2]!)
    for (const annotation of await page.getAnnotations())
      if (annotation.subtype === 'Link')
        links.push({ page: number, inside: !!annotation.dest, url: annotation.url })
    const content = await page.getTextContent()
    for (const item of content.items) {
      if (!('str' in item) || !item.str.trim()) continue
      const [, , , , x, y] = item.transform as number[]
      pieces.push({ page: number, text: item.str, x: x!, y: y!, right: x! + item.width })
    }
  }
  return { pages: pdf.numPages, pieces, links, width: widths[0]! }
}

/** Puts the page's text on the server, so that the session starts with it. */
async function setText(id: string, content: string): Promise<void> {
  const current = await backendRequest('GET', `/document/${id}/content/`)
  const baseRevision = current.headers.get('etag')?.replace(/"/g, '')
  const response = await backendRequest('PUT', `/document/${id}/content/`, {
    content,
    baseRevision,
  })
  expect(response.ok, await response.clone().text()).toBe(true)
}

/**
 * `print()` of the print frame only counts: headless Chrome has no dialog, and the frame would
 * be gone after it. The test reads the frame's document instead.
 */
async function stubPrint(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (window !== window.top) return
    const original = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow')!
    Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
      configurable: true,
      get(this: HTMLIFrameElement) {
        const win = original.get!.call(this) as (Window & { print(): void }) | null
        if (win)
          win.print = () => {
            const top = window as unknown as { printed?: number }
            top.printed = (top.printed ?? 0) + 1
          }
        return win
      },
    })
  })
}

const printed = (page: Page) => page.evaluate(() => (window as { printed?: number }).printed ?? 0)

/**
 * Prints the document of the print frame with `page.pdf()`, which prints only a top-level page:
 * the print document becomes one, in the same origin, where the pictures' blob URLs and the
 * fonts load.
 */
async function framePdf(page: Page, context: BrowserContext, baseURL: string | undefined) {
  const html = await page
    .locator('[data-testid="print-frame"]')
    .evaluate((iframe) => (iframe as HTMLIFrameElement).contentDocument!.documentElement.outerHTML)
  const sheet = await context.newPage()
  // a document of the app's origin that runs no app
  await sheet.goto(new URL('/config.json', baseURL).href)
  await sheet.setContent(`<!doctype html>${html}`)
  await sheet.evaluate(async () => {
    await document.fonts.ready
    await Promise.all([...document.images].map((img) => img.decode()))
  })
  const bytes = await sheet.pdf({ format: 'A4' })
  await sheet.close()
  return bytes
}

test.describe('print / save as PDF', () => {
  test.skip(({ isMobile }) => isMobile, 'the same on phones; the web client is for desktops')

  test('prints the rendered page with its pictures, header and page numbers', async ({
    page,
    context,
    baseURL,
  }, testInfo) => {
    test.setTimeout(120_000)
    const root = ((await (await backendRequest('GET', '/section/')).json()) as { id: string }).id
    const folderName = testName('Druck', testInfo)
    const created = await backendRequest('POST', '/section/', { parent: root, name: folderName })
    expect(created.ok).toBe(true)
    const folder = ((await created.json()) as { id: string }).id
    await uploadResource(folder, 'garden.jpg', fixture('garden.jpg'), 'image/jpeg')
    await uploadResource(folder, 'plan.png', fixture('plan.png'), 'image/png')
    await uploadResource(folder, 'bracket.stl', fixture('bracket.stl'), 'model/stl')
    const id = await createDocument('Küche', { parent: folder })
    await setText(id, fixture('page.md').toString('utf8'))

    await stubPrint(page)
    await login(page)
    await page.goto(`/document/${id}`)
    await expect(page.getByTestId('document-title')).toHaveText('Küchenumbau – Druckprobe')

    await page.getByRole('button', { name: 'More' }).click()
    await page.getByTestId('print-document').click()
    // the one missing picture of the fixture: asked before the dialog; the still of the model is
    // rendered by the backend first
    const confirm = page.getByTestId('confirm-button')
    await expect(page.getByText('The image "Missing picture" could not be loaded')).toBeVisible({
      timeout: 90_000,
    })
    expect(await printed(page)).toBe(0)
    await confirm.click()
    await expect.poll(() => printed(page)).toBe(1)

    const frame = page.frameLocator('[data-testid="print-frame"]')
    const article = frame.locator('article.markdown-preview')
    await expect(article.locator('.print-header .print-header__meta')).toContainText(
      `${folderName}/Küche.md`,
    )
    await expect(article.locator('.print-header .print-header__meta')).toContainText('Last changed')
    expect(await article.locator('details:not([open])').count()).toBe(0)
    await expect(article.locator('figure.print-model figcaption')).toHaveText('bracket.stl')
    await expect(article.locator('.print-image-missing')).toHaveCount(1)
    // every picture is there: the photo, the plan, the still of the model
    const sizes = await article
      .locator('img')
      .evaluateAll((images) => images.map((img) => (img as HTMLImageElement).naturalWidth))
    expect(sizes).toHaveLength(3)
    for (const width of sizes) expect(width).toBeGreaterThan(0)
    // the header links to the page in the web client, links to files of the wiki to theirs
    await expect(article.locator('.print-header__meta a')).toHaveAttribute(
      'href',
      new URL(`/document/${id}`, baseURL).href,
    )
    await expect(article.getByText('the plan as a file', { exact: true })).toHaveAttribute(
      'href',
      new RegExp(`^${new URL('/resource/', baseURL).href}[^/]+$`),
    )
    // links to pages the wiki does not have keep only their text
    await expect(article.getByText('the garden', { exact: true })).not.toHaveAttribute('href', /.*/)

    const bytes = await framePdf(page, context, baseURL)
    writeFileSync(testInfo.outputPath('print.pdf'), bytes)
    if (process.env.E2E_PRINT_PDF) writeFileSync(process.env.E2E_PRINT_PDF, bytes)

    const pdf = await readPdf(new Uint8Array(bytes))
    expect(pdf.pages).toBeGreaterThanOrEqual(3)
    // real, selectable text, umlauts and other Latin letters included; letters of another font
    // subset are pieces of their own
    const text = pdf.pieces.map((p) => p.text.replace(/\s+/g, '')).join('')
    for (const words of ['GrüßeausKöln', 'Łódź', 'Ševčík', 'Measuretwice', 'Imagenotavailable'])
      expect(text).toContain(words)
    // the fonts of the bundle, not a fallback
    const raw = Buffer.from(bytes).toString('latin1')
    expect(raw).toMatch(/NotoSans-/)
    expect(raw).toMatch(/NotoSansMono-/)
    // page numbers and the title in the footer of every page
    for (let number = 1; number <= pdf.pages; number++) {
      const onPage = pdf.pieces.filter((p) => p.page === number).map((p) => p.text)
      expect(onPage).toContain(`${number} / ${pdf.pages}`)
      expect(onPage.join(' ')).toContain('Küchenumbau – Druckprobe')
    }
    // the header row of the long table repeats on the next page
    expect(pdf.pieces.filter((p) => p.text === 'Shop').length).toBeGreaterThan(1)
    // nothing runs off the page; the long code lines wrap
    for (const piece of pdf.pieces) expect(piece.right).toBeLessThanOrEqual(pdf.width)
    const find = (marker: string) => pdf.pieces.find((p) => p.text.includes(marker))!
    const [start, end] = [find('LONG_LINE_START'), find('LONG_LINE_END')]
    // a later line: lower on the page (PDF y grows upwards), or on a later page
    expect(end.page > start.page || end.y < start.y).toBe(true)
    // a line without spaces breaks anywhere
    const unspaced = pdf.pieces.filter((p) => p.text.includes('abcdef0123456789'))
    expect(new Set(unspaced.map((p) => `${p.page} ${p.y}`)).size).toBeGreaterThan(1)

    // Ctrl+P in the document view prints the page the same way
    await page.locator('body').press('Control+p')
    await confirm.click({ timeout: 30_000 })
    await expect.poll(() => printed(page)).toBe(2)
  })

  test('prints a folder with a contents page, every page on its own sheet', async ({
    page,
    context,
    baseURL,
  }, testInfo) => {
    test.setTimeout(120_000)
    const root = ((await (await backendRequest('GET', '/section/')).json()) as { id: string }).id
    const folderName = testName('Werkstatt', testInfo)
    const created = await backendRequest('POST', '/section/', { parent: root, name: folderName })
    const folder = ((await created.json()) as { id: string }).id
    const sub = await backendRequest('POST', '/section/', { parent: folder, name: 'Tools' })
    const tools = ((await sub.json()) as { id: string }).id
    await uploadResource(folder, 'garden.jpg', fixture('garden.jpg'), 'image/jpeg')
    const index = await createDocument('index', { parent: folder })
    await setText(
      index,
      '# Workshop\n\nSee [the drill](Tools/Drill.md#safety), [the list](Second.md).\n',
    )
    const second = await createDocument('Second', { parent: folder })
    await setText(second, '# Shopping list\n\n[Back](index.md) [Web](https://example.com)\n')
    const drill = await createDocument('Drill', { parent: tools })
    await setText(drill, '# Drill\n\n![Garden](../garden.jpg)\n\n## Safety\n\nGloves.\n')

    await stubPrint(page)
    await login(page)
    await page.goto(`/section/${folder}`)
    await page
      .locator('header')
      .getByRole('button', { name: `Actions for ${folderName}` })
      .click()
    await page.getByTestId('item-print-folder').click()
    const dialog = page.getByTestId('print-folder-dialog')
    await expect(dialog.getByTestId('print-folder-summary')).toContainText(
      `3 pages with 1 image from “${folderName}”`,
    )
    await dialog.getByTestId('print-folder-confirm').click()
    await expect.poll(() => printed(page), { timeout: 60_000 }).toBe(1)
    await expect(dialog).toBeHidden()

    const frame = page.frameLocator('[data-testid="print-frame"]')
    // the index page first, then the subfolder, then the other pages
    await expect(frame.locator('.print-contents li a')).toHaveText([
      'Workshop',
      'Drill',
      'Shopping list',
    ])
    await expect(frame.locator('#print-page-1 > p a').first()).toHaveAttribute('href', '#p2-safety')
    await expect(frame.locator('.print-contents .print-header__meta a')).toHaveAttribute(
      'href',
      new URL(`/section/${folder}`, baseURL).href,
    )

    const bytes = await framePdf(page, context, baseURL)
    writeFileSync(testInfo.outputPath('folder.pdf'), bytes)
    const pdf = await readPdf(new Uint8Array(bytes))
    expect(pdf.pages).toBe(4)
    // every page has its own title in the footer, the contents page the folder's
    const footer = (number: number) =>
      pdf.pieces
        .filter((p) => p.page === number && p.y < 60)
        .map((p) => p.text)
        .join(' ')
    expect(footer(1)).toContain(folderName)
    expect(footer(2)).toContain('Workshop')
    expect(footer(3)).toContain('Drill')
    expect(footer(4)).toContain('Shopping list')
    expect(footer(4)).toContain('4 / 4')
    // the contents and the links between the pages lead into the document, the web link out
    expect(pdf.links.filter((l) => l.page === 1 && l.inside)).toHaveLength(3)
    expect(pdf.links.filter((l) => l.page === 2 && l.inside)).toHaveLength(2)
    expect(pdf.links.filter((l) => l.page === 4 && l.inside)).toHaveLength(1)
    expect(pdf.links.some((l) => l.page === 4 && l.url === 'https://example.com/')).toBe(true)
  })
})
