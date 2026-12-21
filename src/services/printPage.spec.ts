import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import { IMAGE_CONCURRENCY } from '@/markdown/print'
import type { ResourceModel, TreeItem } from '@/api'
import { createFetchMock } from '@/test/fetchMock'

import { PrintPictures, isPhoto, printDocumentHtml, printFolder, printPage } from './printPage'
import type { PrintPageOptions } from './printPage'
import { clearResourceUrls, resourceObjectUrl, setLocalBytes } from './resourceUrls'

const resource = (fields: Partial<ResourceModel>): ResourceModel => ({
  type: 'resource',
  id: 'r1',
  name: 'garden.jpg',
  filesize: 3_000_000,
  modtime: 'a',
  mimeType: 'image/jpeg',
  kind: 'image',
  thumbnail: true,
  ...fields,
})

function api(thumbnail: () => Response = () => new Response('small')) {
  const mock = createFetchMock({
    'GET /resource/r1/content/': () => new Response('original'),
    'GET /resource/r1/thumbnail/': thumbnail,
  })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  return mock
}

const paths = (mock: ReturnType<typeof api>) =>
  mock.requests.map((r) => new URL(r.url).pathname + new URL(r.url).search)

let made = 0
beforeEach(() => {
  made = 0
  URL.createObjectURL = vi.fn(() => `blob:${++made}`)
  URL.revokeObjectURL = vi.fn()
})
afterEach(() => {
  clearResourceUrls()
  vi.restoreAllMocks()
})

describe('isPhoto', () => {
  it('takes images with a thumbnail that are no line art', () => {
    expect(isPhoto(resource({}))).toBe(true)
    expect(isPhoto(resource({ name: 'x.webp', mimeType: 'image/webp' }))).toBe(true)
    expect(isPhoto(resource({ name: 'plan.png', mimeType: 'image/png' }))).toBe(false)
    expect(isPhoto(resource({ name: 'anim.gif', mimeType: 'image/gif' }))).toBe(false)
    expect(isPhoto(resource({ name: 'logo.svg', mimeType: 'image/svg+xml' }))).toBe(false)
    expect(isPhoto(resource({ thumbnail: false }))).toBe(false)
    expect(isPhoto(resource({ name: 'part.stl', kind: 'other', model: true }))).toBe(false)
  })
})

describe('PrintPictures', () => {
  const pictures = () => new PrintPictures(new AbortController().signal)

  it('prints a photo as the 1024 px thumbnail', async () => {
    const mock = api()
    expect(await pictures().image(resource({}))).toBe('blob:1')
    expect(paths(mock)).toEqual(['/resource/r1/thumbnail/?size=1024'])
  })

  it('takes the original when the preview has downloaded it already', async () => {
    const mock = api()
    const original = await resourceObjectUrl(resource({}))
    expect(await pictures().image(resource({}))).toBe(original)
    expect(paths(mock)).toEqual(['/resource/r1/content/'])
  })

  it('takes a file the server does not have yet from this browser', async () => {
    const mock = api()
    setLocalBytes(async () => new Blob(['local']))
    const pending = resource({
      id: 'staged:r-9',
      pending: { reservationId: 'r-9', state: 'staged' },
    })
    expect(await pictures().image(pending)).toMatch(/^blob:/)
    expect(await pictures().still({ ...pending, name: 'part.stl' })).toBeNull()
    expect(paths(mock)).toEqual([])
    setLocalBytes(null)
  })

  it('prints the box of the preview for a file another browser still uploads', async () => {
    const mock = api()
    const pending = resource({
      id: 'id-torte',
      name: 'torte.png',
      pending: {
        reservationId: 'r-anna',
        state: 'registered',
        uploader: { accountId: 'a-anna', displayName: 'Anna', color: '#e91e63', device: 'Pixel 8' },
      },
    })
    const url = await pictures().image(pending)
    expect(decodeURIComponent(url)).toContain('Waiting for upload from Anna (Pixel 8)')
    // the signed-in account's own file on another device
    const mine = await new PrintPictures(new AbortController().signal, 'a-anna').image(pending)
    expect(decodeURIComponent(mine)).toContain('Waiting for upload from you (Pixel 8)')
    expect(paths(mock)).toEqual([])
  })

  it('prints line art as the original', async () => {
    const mock = api()
    await pictures().image(resource({ name: 'plan.png', mimeType: 'image/png' }))
    expect(paths(mock)).toEqual(['/resource/r1/content/'])
  })

  it('takes the original when the thumbnail fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const mock = api(() => new Response('nope', { status: 500 }))
    expect(await pictures().image(resource({}))).toBe('blob:1')
    expect(paths(mock)).toEqual(['/resource/r1/thumbnail/?size=1024', '/resource/r1/content/'])
  })

  it('downloads nothing more once the print is stopped', async () => {
    const mock = api()
    const stop = new AbortController()
    stop.abort()
    await expect(new PrintPictures(stop.signal).image(resource({}))).rejects.toThrow()
    expect(paths(mock)).toEqual([])
  })

  it('takes the still of a model, none without a thumbnail', async () => {
    const mock = api()
    const model = resource({ name: 'part.stl', kind: 'other', model: true })
    expect(await pictures().still(model)).toBe('blob:1')
    expect(await pictures().still({ ...model, thumbnail: false })).toBeNull()
    expect(paths(mock)).toEqual(['/resource/r1/thumbnail/?size=1024'])
  })

  it('revokes its own pictures, not the copies of the preview', async () => {
    api()
    const own = pictures()
    await own.image(resource({}))
    own.revoke()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
    // one that arrives later goes at once
    await own.image(resource({ name: 'plan.png', mimeType: 'image/png' }))
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:2')
  })
})

describe('printDocumentHtml', () => {
  it('renders the page with both stylesheets and holds its images back', () => {
    const html = printDocumentHtml(
      '# Küche\n\n![Plan](plan.png) ![Web](https://x.de/a.png)',
      'A <b>',
      'de',
    )
    const doc = new DOMParser().parseFromString(html, 'text/html')
    expect(doc.documentElement.lang).toBe('de')
    expect(doc.title).toBe('A <b>')
    expect(doc.querySelectorAll('style')).toHaveLength(2)
    const root = doc.querySelector('article.markdown-preview')!
    expect(root.querySelector('h2')?.textContent).toBe('Küche¶')
    const images = [...root.querySelectorAll('img')]
    expect(images.map((img) => img.getAttribute('src'))).toEqual([null, null])
    expect(images.map((img) => img.dataset.resourceSrc)).toEqual(['plan.png', 'https://x.de/a.png'])
  })
})

describe('printPage', () => {
  /** The print function of each print document, in the order they were made. */
  const prints = new Map<HTMLIFrameElement, ReturnType<typeof vi.fn>>()
  const descriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc')

  // jsdom does not load `srcdoc`: write it into the frame's document when it loads, before
  // printPage looks at it
  beforeEach(() => {
    Object.defineProperty(HTMLIFrameElement.prototype, 'srcdoc', {
      configurable: true,
      set(this: HTMLIFrameElement, html: string) {
        this.addEventListener(
          'load',
          () => {
            const doc = this.contentDocument!
            doc.open()
            doc.write(html)
            doc.close()
            const print = vi.fn()
            this.contentWindow!.print = print
            prints.set(this, print)
          },
          { once: true },
        )
      },
    })
  })
  afterEach(() => {
    if (descriptor) Object.defineProperty(HTMLIFrameElement.prototype, 'srcdoc', descriptor)
    else delete (HTMLIFrameElement.prototype as { srcdoc?: string }).srcdoc
    prints.clear()
    document.body.innerHTML = ''
  })

  const options = (fields: Partial<PrintPageOptions> = {}): PrintPageOptions => ({
    text: '# Küche\n\nText',
    title: 'Küche',
    pagePath: 'Küche.md',
    resolve: () => undefined,
    itemAt: () => undefined,
    ...fields,
  })
  const frames = () => document.querySelectorAll<HTMLIFrameElement>('[data-testid="print-frame"]')

  it('prints from a sandboxed frame and takes it away after printing', async () => {
    const result = await printPage(options({ header: { title: 'Küche', path: 'Küche.md' } }))
    expect(result).toEqual({ missingImages: [], printed: true })
    const [iframe] = frames()
    expect(iframe?.getAttribute('sandbox')).toBe('allow-same-origin allow-modals')
    expect(iframe?.contentDocument?.title).toBe('Küche')
    expect(iframe?.contentDocument?.querySelector('.print-header')).not.toBeNull()
    expect(prints.get(iframe!)).toHaveBeenCalledTimes(1)
    // Firefox and Safari return from print() with the dialog open: the frame stays until then
    expect(frames()).toHaveLength(1)
    iframe!.contentWindow!.dispatchEvent(new Event('afterprint'))
    expect(frames()).toHaveLength(0)
  })

  it('links the header and other pages to this web client, by id', async () => {
    const items: Record<string, TreeItem> = {
      'Garten.md': { type: 'document', id: 'd-garten', name: 'Garten', filesize: 0, modtime: '' },
      'plan.pdf': { type: 'resource', id: 'r-plan', name: 'plan.pdf', filesize: 0, modtime: '' },
      'neu.pdf': {
        type: 'resource',
        id: 'local-1',
        name: 'neu.pdf',
        filesize: 0,
        modtime: '',
        pending: { reservationId: 'x', state: 'staged' },
      },
    }
    await printPage(
      options({
        text: '[Garten](Garten.md) [Plan](plan.pdf) [Neu](neu.pdf) [Weg](Weg.md)',
        header: { title: 'Küche', path: 'Küche.md', id: 'd-kueche' },
        itemAt: (path) => items[path],
      }),
    )
    const doc = frames()[0]!.contentDocument!
    const origin = window.location.origin
    expect(doc.querySelector('.print-header__meta a')?.getAttribute('href')).toBe(
      `${origin}/document/d-kueche`,
    )
    expect([...doc.querySelectorAll('article > p a')].map((a) => a.getAttribute('href'))).toEqual([
      `${origin}/document/d-garten`,
      `${origin}/resource/r-plan`,
      // only in this browser, and not in the wiki: only the text is left
      null,
      null,
    ])
  })

  it('asks before printing with missing images, and prints nothing when told so', async () => {
    const confirmMissing = vi.fn(async () => false)
    const result = await printPage(options({ text: '![Plan](plan.png)', confirmMissing }))
    expect(confirmMissing).toHaveBeenCalledWith(['Plan'])
    expect(result).toEqual({ missingImages: ['Plan'], printed: false })
    expect(frames()).toHaveLength(0)
    expect([...prints.values()].map((print) => print.mock.calls.length)).toEqual([0])
  })

  it('prints a folder: a contents page, then the pages with their images by wiki path', async () => {
    const resolve = vi.fn<(href: string) => ResourceModel | undefined>(() => undefined)
    const confirmMissing = vi.fn(async () => true)
    const result = await printFolder({
      folder: { title: 'Kitchen', path: 'Kitchen' },
      pages: [
        {
          text: '# Start\n\n[Oven](Tools/Oven.md)',
          header: { title: 'Start', path: 'Kitchen/index.md' },
        },
        { text: '![Door](door.jpg)', header: { title: 'Oven', path: 'Kitchen/Tools/Oven.md' } },
      ],
      resolve,
      itemAt: () => undefined,
      confirmMissing,
    })
    expect(result).toEqual({ missingImages: ['Door'], printed: true })
    expect(resolve).toHaveBeenCalledWith('/Kitchen/Tools/door.jpg')
    const doc = frames()[0]!.contentDocument!
    expect(doc.title).toBe('Kitchen')
    expect([...doc.body.children].map((e) => e.id || e.className)).toEqual([
      'markdown-preview print-contents',
      'print-page-1',
      'print-page-2',
    ])
    expect(doc.querySelector('#print-page-1 p a')?.getAttribute('href')).toBe('#print-page-2')
    expect(prints.get(frames()[0]!)).toHaveBeenCalledTimes(1)
  })

  it('takes the frame of a folder print away when it is stopped', async () => {
    const stop = new AbortController()
    const pending = printFolder({
      folder: { title: 'Kitchen', path: 'Kitchen' },
      pages: [{ text: '![Web](https://x.example/a.png)', header: { title: 'A', path: 'A.md' } }],
      resolve: () => undefined,
      itemAt: () => undefined,
      signal: stop.signal,
    })
    await vi.waitFor(() => expect(frames()).toHaveLength(1))
    stop.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(frames()).toHaveLength(0)
  })

  it('asks for no more pictures of a folder once it is stopped', async () => {
    // the downloads answer only when they are stopped
    const fetchFn = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
        ),
    )
    setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: fetchFn as typeof fetch }))
    const resolve = vi.fn(() => resource({}))
    const stop = new AbortController()
    const count = IMAGE_CONCURRENCY * 2
    const pending = printFolder({
      folder: { title: 'Kitchen', path: 'Kitchen' },
      pages: [
        {
          text: Array.from({ length: count }, (_, i) => `![P${i}](p${i}.jpg)`).join(' '),
          header: { title: 'A', path: 'A.md' },
        },
      ],
      resolve,
      itemAt: () => undefined,
      signal: stop.signal,
    })
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(IMAGE_CONCURRENCY))
    stop.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await new Promise((done) => setTimeout(done, 0))
    expect(resolve).toHaveBeenCalledTimes(IMAGE_CONCURRENCY)
    expect(fetchFn).toHaveBeenCalledTimes(IMAGE_CONCURRENCY)
  })

  it('prepares its own pages, not page elements a page brings in its HTML', async () => {
    const result = await printFolder({
      folder: { title: 'Kitchen', path: 'Kitchen' },
      pages: [
        {
          text: '<article class="markdown-preview">raw</article>\n\n[Oven](Oven.md)',
          header: { title: 'Start', path: 'Kitchen/index.md' },
        },
        { text: 'Hot', header: { title: 'Oven', path: 'Kitchen/Oven.md' } },
      ],
      resolve: () => undefined,
      itemAt: () => undefined,
    })
    expect(result.printed).toBe(true)
    const doc = frames()[0]!.contentDocument!
    expect(doc.querySelector('#print-page-2 .print-header__title')?.textContent).toBe('Oven')
    expect(doc.querySelector('#print-page-1 .print-header__title')?.textContent).toBe('Start')
  })

  it('stops a print that is still being made when the next one starts', async () => {
    let answer: ((print: boolean) => void) | undefined
    const first = printPage(
      options({
        text: '![Plan](plan.png)',
        confirmMissing: () => new Promise((resolve) => (answer = resolve)),
      }),
    )
    await vi.waitFor(() => expect(answer).toBeDefined())
    const second = printPage(options())
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    await second
    answer!(true)
    // only the second one printed, and its frame is the only one
    expect(frames()).toHaveLength(1)
    expect([...prints.values()].map((print) => print.mock.calls.length)).toEqual([0, 1])
  })

  it('takes the frame away when the page is left, also with the dialog open', async () => {
    const stop = new AbortController()
    await printPage(options({ signal: stop.signal }))
    expect(frames()).toHaveLength(1)
    stop.abort()
    expect(frames()).toHaveLength(0)
  })

  it('stops at once while an image of the web loads, without waiting for its deadline', async () => {
    const stop = new AbortController()
    // jsdom loads no images: this one would wait out its 30 s, longer than the test may take
    const pending = printPage(
      options({ text: '![Web](https://x.example/a.png)', signal: stop.signal }),
    )
    await vi.waitFor(() => expect(prints.size).toBe(1))
    stop.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(frames()).toHaveLength(0)
  })

  it('stops before the dialog when the page is left while the pictures load', async () => {
    // the photo's download answers only when it is stopped
    const fetchFn = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
        ),
    )
    setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: fetchFn as typeof fetch }))
    const stop = new AbortController()
    const pending = printPage(
      options({ text: '![Photo](garden.jpg)', resolve: () => resource({}), signal: stop.signal }),
    )
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalled())
    stop.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(frames()).toHaveLength(0)
    expect([...prints.values()].map((print) => print.mock.calls.length)).toEqual([0])
  })
})
