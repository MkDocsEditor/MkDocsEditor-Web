import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  FONT_TIMEOUT_MS,
  IMAGE_CONCURRENCY,
  IMAGE_TIMEOUT_MS,
  RESOLVE_TIMEOUT_MS,
  countPrintImages,
  cssString,
  holdImagesForPrint,
  prepareFolderForPrint,
  prepareForPrint,
  renderForPrint,
  resolveWikiPath,
  webClientLink,
} from './print'
import type { PrintFolderPage, PrintLinkTarget, PrintLinks, PrintOptions } from './print'
import { renderMarkdown } from './render'

/** A rendered page in the document, as a client has it before printing. */
function page(markdown: string): HTMLElement {
  document.body.innerHTML = ''
  const root = document.createElement('article')
  root.className = 'markdown-preview'
  root.innerHTML = renderMarkdown(markdown)
  document.body.append(root)
  return root
}

interface FakeFace {
  family: string
  load: ReturnType<typeof vi.fn>
}

/** `document.fonts`, which jsdom lacks; `ready` resolves when the test says so. */
function fakeFonts(families: string[]) {
  let finish!: () => void
  const ready = new Promise<void>((resolve) => (finish = resolve))
  const faces: FakeFace[] = families.map((family) => ({ family, load: vi.fn(async () => {}) }))
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { ready, forEach: (callback: (face: FakeFace) => void) => faces.forEach(callback) },
  })
  return { faces, finish }
}

const hooks = (overrides: Partial<PrintOptions> = {}): PrintOptions => ({
  resolveImage: async (src) => `blob:${src}`,
  modelStill: async (src) => `blob:still-${src}`,
  ...overrides,
})

/** The pages and files of the wiki that links of the tests lead to, by path. */
const wikiItems: Record<string, PrintLinkTarget> = {
  'Garden.md': { type: 'document', id: 'd-garden' },
  'Garden/Beds.md': { type: 'document', id: 'd-beds' },
  'House/index.md': { type: 'document', id: 'd-house' },
  'House/plan.pdf': { type: 'resource', id: 'r-plan' },
  'index.md': { type: 'document', id: 'd-index' },
}

const webClient: PrintLinks = {
  webClientUrl: 'https://edit.example.com/',
  linkTarget: (path) => wikiItems[path] ?? null,
}

/** Settles the image with this link once it has its picture. */
async function settle(root: HTMLElement, src: string, outcome: 'load' | 'error'): Promise<void> {
  let img: HTMLImageElement | null = null
  await vi.waitFor(() => {
    img = root.querySelector<HTMLImageElement>(`img[src="${src}"]`)
    expect(img).not.toBeNull()
  })
  img!.dispatchEvent(new Event(outcome))
}

/** Whether the promise has settled, after the pending callbacks ran. */
async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false
  void promise.then(() => (settled = true))
  await new Promise((resolve) => setTimeout(resolve, 0))
  return settled
}

afterEach(() => {
  document.documentElement.lang = ''
  delete (document as { fonts?: unknown }).fonts
  document.head.innerHTML = ''
  document.body.innerHTML = ''
})

describe('prepareForPrint', () => {
  it('opens collapsible admonitions', async () => {
    const root = page('??? note "Closed"\n    Inside\n\n???+ tip "Open"\n    Too')
    expect(root.querySelector('details')?.open).toBe(false)
    await prepareForPrint(root, hooks())
    expect([...root.querySelectorAll('details')].map((d) => d.open)).toEqual([true, true])
  })

  it('waits for every image and the fonts', async () => {
    const fonts = fakeFonts(['"MkDocs Print Sans"', 'MkDocs Print Mono', 'Roboto'])
    const root = page('![One](a.png) ![Two](sub/b.jpg)')
    const done = prepareForPrint(root, hooks())

    await settle(root, 'blob:a.png', 'load')
    expect(await isSettled(done)).toBe(false)
    await settle(root, 'blob:sub/b.jpg', 'load')
    expect(await isSettled(done)).toBe(false)
    fonts.finish()
    expect(await done).toEqual({ missingImages: [] })
    // only the print fonts: the screen never asks for them
    expect(fonts.faces.map((f) => f.load.mock.calls.length)).toEqual([1, 1, 0])
  })

  it('takes the link a client held back in data-resource-src', async () => {
    const root = page('![Plan](plan.png)')
    const img = root.querySelector('img')!
    img.dataset.resourceSrc = img.getAttribute('src')!
    img.removeAttribute('src')
    const resolveImage = vi.fn(async (src: string) => `blob:${src}`)
    const done = prepareForPrint(root, hooks({ resolveImage }))
    await settle(root, 'blob:plan.png', 'load')
    await done
    expect(resolveImage).toHaveBeenCalledWith('plan.png')
  })

  it('reports images that are not there or fail, and puts a box in their place', async () => {
    const root = page('![Garden](garden.jpg) ![](sub/my%20plan.png) ![Broken](broken.png)')
    const done = prepareForPrint(
      root,
      hooks({ resolveImage: async (src) => (src === 'garden.jpg' ? null : `blob:${src}`) }),
    )
    await settle(root, 'blob:sub/my%20plan.png', 'load')
    await settle(root, 'blob:broken.png', 'error')
    expect(await done).toEqual({ missingImages: ['Garden', 'Broken'] })

    const boxes = [...root.querySelectorAll('.print-image-missing')]
    expect(boxes.map((b) => b.querySelector('.print-image-missing__name')?.textContent)).toEqual([
      'Garden',
      'Broken',
    ])
    expect(boxes[0]?.textContent).toBe('GardenImage not available')
    expect(root.querySelectorAll('img')).toHaveLength(1)
  })

  it('names a failed image without alt text by its file name', async () => {
    const root = page('![](sub/my%20plan.png)')
    const done = prepareForPrint(root, hooks({ resolveImage: async () => null }))
    expect(await done).toEqual({ missingImages: ['my plan.png'] })
  })

  it('counts a hook that throws as a missing image', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const root = page('![Plan](plan.png)')
    const done = prepareForPrint(
      root,
      hooks({ resolveImage: () => Promise.reject(new Error('offline')) }),
    )
    expect(await done).toEqual({ missingImages: ['Plan'] })
    expect(console.warn).toHaveBeenCalled()
  })

  it('shows 3D models as stills with their file name', async () => {
    const root = page('![Bracket](parts/bracket.stl){ width="300" } ![](box.SCAD)')
    const resolveImage = vi.fn(async (src: string) => `blob:${src}`)
    const done = prepareForPrint(
      root,
      hooks({
        resolveImage,
        modelStill: async (src) => (src === 'box.SCAD' ? null : `blob:still-${src}`),
      }),
    )
    await settle(root, 'blob:still-parts/bracket.stl', 'load')
    expect(await done).toEqual({ missingImages: ['box.SCAD'] })
    expect(resolveImage).not.toHaveBeenCalled()

    const figure = root.querySelector('figure.print-model')!
    expect(figure.querySelector('img')?.getAttribute('width')).toBe('300')
    expect(figure.querySelector('img')?.alt).toBe('Bracket')
    expect(figure.querySelector('figcaption')?.textContent).toBe('bracket.stl')
    expect(root.querySelector('.print-image-missing')?.textContent).toContain('3D model')
  })

  it('points links to other pages and files at the web client', async () => {
    const root = page(
      [
        '[Other](../Garden/Beds.md#roses) [Index](./) [File](plan.pdf) [Top](/index.md)',
        '[Gone](Nowhere.md) [Part](#part) [Web](https://example.com/x) https://example.com',
        '[Mail](mailto:a@b.de)',
      ].join('\n'),
    )
    await prepareForPrint(root, hooks({ ...webClient, pagePath: 'House/Kitchen.md' }))
    const links = [...root.querySelectorAll('a')].map((a) => ({
      href: a.getAttribute('href'),
      wiki: a.classList.contains('print-wiki-link'),
      shown: a.classList.contains('print-url-shown'),
    }))
    expect(links).toEqual([
      { href: 'https://edit.example.com/document/d-beds', wiki: true, shown: false },
      { href: 'https://edit.example.com/document/d-house', wiki: true, shown: false },
      { href: 'https://edit.example.com/resource/r-plan', wiki: true, shown: false },
      { href: 'https://edit.example.com/document/d-index', wiki: true, shown: false },
      // not in the wiki: only its text is left
      { href: null, wiki: false, shown: false },
      { href: '#part', wiki: false, shown: false },
      { href: 'https://example.com/x', wiki: false, shown: false },
      // the text is the address already: it is not printed again
      { href: 'https://example.com', wiki: false, shown: true },
      { href: 'mailto:a@b.de', wiki: false, shown: false },
    ])
  })

  it('keeps only the text of wiki links without a web client address', async () => {
    const root = page('[Other](../Garden/Beds.md) [Web](https://example.com)')
    await prepareForPrint(
      root,
      hooks({ linkTarget: webClient.linkTarget, pagePath: 'House/Kitchen.md' }),
    )
    const [other, web] = root.querySelectorAll('a')
    expect(other?.hasAttribute('href')).toBe(false)
    expect(other?.textContent).toBe('Other')
    expect(web?.getAttribute('href')).toBe('https://example.com')
  })

  it('adds the header block, with the title in the footer', async () => {
    document.documentElement.lang = 'en-US'
    const root = page('Some text')
    await prepareForPrint(
      root,
      hooks({
        header: {
          title: 'Kitchen "Plan"',
          path: 'House/Kitchen.md',
          changed: '2026-12-21T12:00:00Z',
          id: 'd/kitchen',
        },
        webClientUrl: 'https://edit.example.com',
      }),
    )
    const header = root.firstElementChild!
    expect(header.matches('header.print-header')).toBe(true)
    expect(header.querySelector('h1.print-header__title')?.textContent).toBe('Kitchen "Plan"')
    const meta = [...header.querySelectorAll('.print-header__meta > span')].map(
      (s) => s.textContent,
    )
    expect(meta).toEqual([
      'House/Kitchen.md',
      'Last changed December 21, 2026',
      'https://edit.example.com/document/d%2Fkitchen',
    ])
    expect(header.querySelector('a')?.getAttribute('href')).toBe(
      'https://edit.example.com/document/d%2Fkitchen',
    )
    expect(document.head.querySelector('style[data-print="footer"]')?.textContent).toContain(
      `@bottom-left { content: ${cssString('Kitchen "Plan"')};`,
    )
  })

  it('moves a heading that says the title into the header instead of printing it twice', async () => {
    const root = page('---\ntitle: Kitchen\ntags: [house]\n---\n# Kitchen\n\nText')
    await prepareForPrint(root, hooks({ header: { title: 'Kitchen', path: 'Kitchen.md' } }))
    expect(root.querySelectorAll('h1')).toHaveLength(1)
    expect(root.querySelector<HTMLElement>('.print-header h1')?.dataset.sourceLine).toBe('0')

    const plain = page('# Kitchen\n\nText')
    await prepareForPrint(plain, hooks({ header: { title: 'Kitchen', path: 'Kitchen.md' } }))
    expect(plain.querySelector('.print-header h2#kitchen')).not.toBeNull()
    expect(plain.querySelectorAll('h1, h2')).toHaveLength(1)
  })

  it('adds no header block without a header', async () => {
    const root = page('# Kitchen\n\nText')
    await prepareForPrint(root, hooks())
    expect(root.querySelector('.print-header')).toBeNull()
    expect(document.head.querySelector('style[data-print]')).toBeNull()
  })
})

/** Rendered pages of a folder print, each in its own element, as a client has them. */
function folder(pages: Record<string, string>): PrintFolderPage[] {
  document.body.innerHTML = ''
  return Object.entries(pages).map(([path, markdown]) => {
    const root = document.createElement('article')
    root.className = 'markdown-preview'
    root.innerHTML = renderMarkdown(markdown)
    for (const img of root.querySelectorAll('img[src]')) {
      img.setAttribute('data-resource-src', img.getAttribute('src')!)
      img.removeAttribute('src')
    }
    document.body.append(root)
    const title = path.replace(/^.*\//, '').replace(/\.md$/, '')
    return { root, header: { title, path } }
  })
}

describe('prepareFolderForPrint', () => {
  const folderHeader = { title: 'Kitchen', path: 'Kitchen' }

  it('puts a contents page with links to every page first', async () => {
    const pages = folder({ 'Kitchen/index.md': 'Start', 'Kitchen/Tools/Knives.md': 'Sharp' })
    await prepareFolderForPrint({ ...hooks(), folder: folderHeader, pages })
    const contents = document.body.firstElementChild!
    expect(contents.matches('nav.markdown-preview.print-contents')).toBe(true)
    expect(contents.querySelector('.print-header__title')?.textContent).toBe('Kitchen')
    const entries = [...contents.querySelectorAll('li')].map((li) => [
      li.querySelector('a')?.getAttribute('href'),
      li.textContent,
    ])
    expect(entries).toEqual([
      ['#print-page-1', 'indexKitchen/index.md'],
      ['#print-page-2', 'KnivesKitchen/Tools/Knives.md'],
    ])
    expect(pages.map((p) => [p.root.id, p.root.classList.contains('print-page')])).toEqual([
      ['print-page-1', true],
      ['print-page-2', true],
    ])
  })

  it('gives every page its header block and its title in the footer', async () => {
    const pages = folder({ 'A/One.md': 'one', 'A/Two.md': 'two' })
    await prepareFolderForPrint({ ...hooks(), folder: { title: 'A "folder"', path: 'A' }, pages })
    expect(pages.map((p) => p.root.querySelector('.print-header__title')?.textContent)).toEqual([
      'One',
      'Two',
    ])
    const rules = document.head.querySelector('style[data-print="footer"]')!.textContent!
    expect(rules).toContain('@page print-contents { @bottom-left { content: "A\\20 \\22 folder')
    expect(rules).toContain('@page print-page-2 { @bottom-left { content: "Two"')
    expect(rules).toContain('#print-page-2 { page: print-page-2; }')
  })

  it('links the headers to the folder and the pages in the web client', async () => {
    const pages = folder({ 'A/One.md': 'one', 'A/Two.md': 'two' })
    pages[0]!.header.id = 'd-one'
    await prepareFolderForPrint({
      ...hooks(),
      webClientUrl: 'https://edit.example.com',
      folder: { title: 'A', path: 'A', id: 's-a' },
      pages,
    })
    const address = (root: Element) =>
      root.querySelector('.print-header__meta a')?.getAttribute('href') ?? null
    expect(address(document.querySelector('nav.print-contents')!)).toBe(
      'https://edit.example.com/section/s-a',
    )
    expect(pages.map((p) => address(p.root))).toEqual([
      'https://edit.example.com/document/d-one',
      null,
    ])
  })

  it('leads links between the printed pages to their place in the document', async () => {
    const pages = folder({
      'Kitchen/index.md': '[Oven](Oven.md) [Door](Oven.md#door) [Tools](Tools/) [Top](#top)',
      'Kitchen/Oven.md': '## Door\n\n[Home](./) [Outside](../Garden.md)[^1]\n\n[^1]: Note',
      'Kitchen/Tools/index.md': '[Up](../index.md)',
    })
    await prepareFolderForPrint({ ...hooks(), ...webClient, folder: folderHeader, pages })
    const links = (n: number) =>
      [...pages[n]!.root.querySelectorAll('p a')].map((a) => a.getAttribute('href'))
    expect(links(0)).toEqual(['#print-page-2', '#p2-door', '#print-page-3', '#p1-top'])
    // the page's own places keep working: its headings and footnotes have the page's prefix
    expect(pages[1]!.root.querySelector('h3')?.id).toBe('p2-door')
    const footnote = pages[1]!.root.querySelector<HTMLAnchorElement>('sup a')!
    expect(pages[1]!.root.querySelector(footnote.getAttribute('href')!)).not.toBeNull()
    // a page that is not printed: in the web client, as on a page of its own
    expect(links(1).slice(0, 2)).toEqual([
      '#print-page-1',
      'https://edit.example.com/document/d-garden',
    ])
    expect(links(2)).toEqual(['#print-page-1'])
  })

  it('asks for images by their path from the top of the wiki', async () => {
    const asked: string[] = []
    const pages = folder({
      'Kitchen/Oven.md': '![Oven](oven%20door.jpg) ![Web](https://x.example/a.png)',
      'Garden/Bed.md': '![Bed](../Garden/img/bed.png) ![Root](/top.png) ![Model](parts/a.stl)',
    })
    const result = prepareFolderForPrint({
      resolveImage: async (src) => (asked.push(src), `blob:${src}`),
      modelStill: async (src) => (asked.push(src), null),
      folder: folderHeader,
      pages,
    })
    for (const src of ['/Kitchen/oven%20door.jpg', '/Garden/img/bed.png', '/top.png'])
      await settle(document.body, `blob:${src}`, 'load')
    await settle(document.body, 'blob:https://x.example/a.png', 'load')
    expect(await result).toEqual({ missingImages: ['Model'] })
    expect([...asked].sort()).toEqual([
      '/Garden/img/bed.png',
      '/Garden/parts/a.stl',
      '/Kitchen/oven%20door.jpg',
      '/top.png',
      'https://x.example/a.png',
    ])
  })

  it('needs a page', async () => {
    await expect(
      prepareFolderForPrint({ ...hooks(), folder: folderHeader, pages: [] }),
    ).rejects.toThrow(RangeError)
  })
})

describe('prepareForPrint deadlines', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('loads a few pictures at a time, each with its deadline from its own start', async () => {
    vi.useFakeTimers()
    const count = IMAGE_CONCURRENCY + 2
    const pages = folder({
      'A/One.md': Array.from({ length: count }, (_, i) => `![P${i}](p${i}.jpg)`).join(' '),
    })
    let active = 0
    let most = 0
    const asked: number[] = []
    const progress: [number, number][] = []
    const done = prepareFolderForPrint({
      // a hook that never answers: the backend is busy with other thumbnails
      resolveImage: () => {
        asked.push(Date.now())
        most = Math.max(most, ++active)
        return new Promise(() => {})
      },
      modelStill: async () => null,
      folder: { title: 'A', path: 'A' },
      pages,
      onProgress: (n, total) => progress.push([n, total]),
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(asked).toHaveLength(IMAGE_CONCURRENCY)
    // the first ones give up; their slots go to the others, which get their full time
    active = 0
    await vi.advanceTimersByTimeAsync(RESOLVE_TIMEOUT_MS)
    expect(asked).toHaveLength(count)
    expect(await isSettledFake(done)).toBe(false)
    await vi.advanceTimersByTimeAsync(RESOLVE_TIMEOUT_MS)
    expect((await done).missingImages).toHaveLength(count)
    expect(most).toBe(IMAGE_CONCURRENCY)
    expect(progress[0]).toEqual([0, count])
    expect(progress.at(-1)).toEqual([count, count])
  })

  it('gives up on an image whose hook never answers', async () => {
    vi.useFakeTimers()
    const root = page('![Stalled](stalled.jpg) ![Model](part.stl)')
    const done = prepareForPrint(
      root,
      hooks({ resolveImage: () => new Promise(() => {}), modelStill: () => new Promise(() => {}) }),
    )
    await vi.advanceTimersByTimeAsync(RESOLVE_TIMEOUT_MS - 1)
    expect(await isSettledFake(done)).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await done).toEqual({ missingImages: ['Stalled', 'Model'] })
    expect(root.querySelectorAll('.print-image-missing')).toHaveLength(2)
  })

  it('gives loading its own time after a slow hook, so a fallback to the original fits', async () => {
    vi.useFakeTimers()
    const root = page('![Slow](slow.jpg) ![Stuck](stuck.jpg)')
    // a thumbnail that timed out, then the original: longer than one download may take
    const late = IMAGE_TIMEOUT_MS + 5_000
    const done = prepareForPrint(
      root,
      hooks({
        resolveImage: (src) =>
          new Promise((resolve) => setTimeout(() => resolve(`blob:${src}`), late)),
      }),
    )
    await vi.advanceTimersByTimeAsync(late)
    // not settle(): its waitFor moves fake time on
    root.querySelector('img[src="blob:slow.jpg"]')!.dispatchEvent(new Event('load'))
    // the other never loads nor fails: it has its own time from here
    await vi.advanceTimersByTimeAsync(IMAGE_TIMEOUT_MS - 1)
    expect(await isSettledFake(done)).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await done).toEqual({ missingImages: ['Stuck'] })
  })

  it('asks for no more pictures once stopped, and rejects', async () => {
    vi.useFakeTimers()
    const stop = new AbortController()
    const pages = folder({
      'A/One.md': Array.from(
        { length: IMAGE_CONCURRENCY * 2 },
        (_, i) => `![P${i}](p${i}.jpg)`,
      ).join(' '),
    })
    let asked = 0
    const done = prepareFolderForPrint({
      resolveImage: () => {
        asked++
        return new Promise((resolve) => setTimeout(() => resolve(null), 1_000))
      },
      modelStill: async () => null,
      folder: { title: 'A', path: 'A' },
      pages,
      signal: stop.signal,
    })
    const failure = done.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    expect(asked).toBe(IMAGE_CONCURRENCY)
    stop.abort()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await failure).toMatchObject({ name: 'AbortError' })
    expect(asked).toBe(IMAGE_CONCURRENCY)
  })

  it('rejects at once when stopped, also while hooks ignore the signal', async () => {
    vi.useFakeTimers()
    const stop = new AbortController()
    const root = page('![A](a.jpg) ![B](b.jpg)')
    const done = prepareForPrint(root, {
      ...hooks({ resolveImage: () => new Promise(() => {}) }),
      signal: stop.signal,
    })
    const failure = done.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    stop.abort()
    // no time passes: the hooks never answer
    await vi.advanceTimersByTimeAsync(0)
    expect(await failure).toMatchObject({ name: 'AbortError' })
  })

  it('rejects a print that was stopped before it began', async () => {
    const stop = new AbortController()
    stop.abort()
    const resolveImage = vi.fn(async (src: string) => `blob:${src}`)
    await expect(
      prepareForPrint(page('![A](a.jpg)'), { ...hooks({ resolveImage }), signal: stop.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(resolveImage).not.toHaveBeenCalled()
  })

  it('prints with fallback fonts when the fonts never get ready', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    fakeFonts(['MkDocs Print Sans'])
    const done = prepareForPrint(page('Text'), hooks())
    await vi.advanceTimersByTimeAsync(FONT_TIMEOUT_MS)
    expect(await done).toEqual({ missingImages: [] })
    expect(console.warn).toHaveBeenCalled()
  })
})

/** `isSettled` for fake timers: lets the pending callbacks run without waiting. */
async function isSettledFake(promise: Promise<unknown>): Promise<boolean> {
  let settled = false
  void promise.then(() => (settled = true))
  await vi.advanceTimersByTimeAsync(0)
  return settled
}

describe('renderForPrint', () => {
  it('holds every image back until prepareForPrint gives it its picture', () => {
    const html = renderForPrint('![Local](a.png) ![Web](https://x.example/b.jpg)\n\n![M](m.stl)')
    const template = document.createElement('template')
    template.innerHTML = html
    const images = [...template.content.querySelectorAll('img')]
    expect(images.map((img) => [img.getAttribute('src'), img.dataset.resourceSrc])).toEqual([
      [null, 'a.png'],
      [null, 'https://x.example/b.jpg'],
      [null, 'm.stl'],
    ])
    expect(countPrintImages(html)).toBe(3)
    expect(countPrintImages(renderForPrint('no pictures'))).toBe(0)
  })

  it('also holds back srcset, the sources of a picture and video posters', () => {
    const template = document.createElement('template')
    template.innerHTML = holdImagesForPrint(
      '<picture><source srcset="big.webp 2x" type="image/webp"><img src="a.png" srcset="a2.png 2x"></picture>' +
        '<video poster="still.jpg" controls></video>',
    )
    const content = template.content
    expect(content.querySelector('source')?.hasAttribute('srcset')).toBe(false)
    expect(content.querySelector('source')?.getAttribute('data-resource-srcset')).toBe(
      'big.webp 2x',
    )
    const img = content.querySelector('img')!
    expect([img.getAttribute('src'), img.getAttribute('srcset')]).toEqual([null, null])
    expect(img.dataset.resourceSrc).toBe('a.png')
    expect(content.querySelector('video')?.hasAttribute('poster')).toBe(false)
  })

  it('holds back the files of videos and sounds', () => {
    const template = document.createElement('template')
    template.innerHTML = holdImagesForPrint(
      '<video src="clip.mp4"><source src="clip.webm"><track src="subs.vtt"></video>' +
        '<audio src="song.mp3"></audio>',
    )
    const held = [...template.content.querySelectorAll('video, source, track, audio')]
    expect(held.map((e) => [e.getAttribute('src'), e.getAttribute('data-resource-src')])).toEqual([
      [null, 'clip.mp4'],
      [null, 'clip.webm'],
      [null, 'subs.vtt'],
      [null, 'song.mp3'],
    ])
  })
})

describe('cssString', () => {
  it('escapes everything that could end the string or the rule', () => {
    expect(cssString('Kitchen 2')).toBe('"Kitchen\\20 2"')
    expect(cssString('Küche')).toBe('"K\\fc che"')
    // a form feed is a line break to CSS: it would end the string, and the rest became rules
    const evil = cssString('a"\\\f} @import url(//x.example/y.css); "\n')
    expect(evil.slice(1, -1)).toMatch(/^[A-Za-z0-9\\ ]*$/)
  })
})

describe('webClientLink', () => {
  const asked: string[] = []
  const links: PrintLinks = {
    webClientUrl: 'https://edit.example.com',
    linkTarget: (path) => {
      asked.push(path)
      return wikiItems[path] ?? null
    },
  }
  const link = (pagePath: string, href: string) => {
    asked.length = 0
    return webClientLink(links, pagePath, href)
  }

  it('asks for the page or file at the path from the top of the wiki, decoded', () => {
    expect(link('House/Kitchen.md', '../Garden/Beds.md#roses')).toBe(
      'https://edit.example.com/document/d-beds',
    )
    expect(asked).toEqual(['Garden/Beds.md'])
    expect(link('House/Kitchen.md', 'plan.pdf?download')).toBe(
      'https://edit.example.com/resource/r-plan',
    )
    expect(link('A/B.md', 'my%20page.md')).toBeNull()
    expect(asked).toEqual(['A/my page.md'])
  })

  it('tries the pages of a folder address as MkDocs does', () => {
    expect(link('A/B.md', 'Sub/')).toBeNull()
    expect(asked).toEqual(['A/Sub.md', 'A/Sub/index.md', 'A/Sub/README.md'])
    expect(link('House/Kitchen.md', './')).toBe('https://edit.example.com/document/d-house')
    expect(link('House/Kitchen.md', '../')).toBe('https://edit.example.com/document/d-index')
    expect(asked).toEqual(['index.md'])
  })

  it('leaves the query and the fragment out of the path', () => {
    expect(resolveWikiPath('A/B.md', 'x%20y.md?a=1#b?c')).toBe('A/x y.md')
    expect(resolveWikiPath('A/B.md', '#b')).toBe('A')
  })

  it('has none for links out of the wiki', () => {
    expect(resolveWikiPath('A/B.md', '../../x.md')).toBeNull()
    expect(link('A/B.md', '../../x.md')).toBeNull()
    expect(asked).toEqual([])
  })

  it('has none without a web client address or a lookup', () => {
    expect(webClientLink({ linkTarget: links.linkTarget }, 'A.md', 'Garden.md')).toBeNull()
    expect(webClientLink({ webClientUrl: 'https://x' }, 'A.md', 'Garden.md')).toBeNull()
  })

  it('takes a failing lookup as none', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const failing: PrintLinks = {
      webClientUrl: 'https://edit.example.com',
      linkTarget: () => {
        throw new Error('broken')
      },
    }
    expect(webClientLink(failing, 'A.md', 'Garden.md')).toBeNull()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
