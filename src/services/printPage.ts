/**
 * "Print / save as PDF…" of a page (`docs/pdf.md` of the backend, section 6): the page is
 * rendered into a hidden iframe with the print stylesheet, made ready with `prepareForPrint`,
 * and printed from there; the browser's dialog saves it as PDF or prints it.
 *
 * Load this module lazily (`import()`): it brings the print stylesheet and its fonts, which the
 * app does not need otherwise.
 */
import { useApi } from '@/api'
import type { ResourceModel } from '@/api'
import { IMAGE_TIMEOUT_MS, prepareForPrint } from '@/markdown/print'
import type { PrintHeader, PrintResult } from '@/markdown/print'
import previewCss from '@/markdown/preview.css?inline'
import printCss from '@/markdown/print.css?inline'
import { renderMarkdown } from '@/markdown/render'
import { extensionOf, resourceKind } from '@/services/icons'
import { isExternalUrl } from '@/services/linkPath'
import { isModel } from '@/services/models'
import { cachedResourceObjectUrl } from '@/services/resourceUrls'

/** The largest thumbnail of the backend: about 150 dpi across the text width of A4. */
export const PRINT_THUMBNAIL_SIZE = 1024

/**
 * A photo, which prints as the 1024 px thumbnail instead of the original: an image with a
 * thumbnail that is no PNG or GIF. Those are mostly line art (floor plans, screenshots), which
 * becomes illegible at 1024 px; SVG and other images have no thumbnail.
 */
export function isPhoto(resource: ResourceModel): boolean {
  if (!resource.thumbnail || isModel(resource) || resourceKind(resource) !== 'image') return false
  const lineArt = ['image/png', 'image/gif', 'image/svg+xml']
  return (
    !lineArt.includes(resource.mimeType ?? '') &&
    !['png', 'gif', 'svg'].includes(extensionOf(resource.name))
  )
}

/**
 * The pictures of one print. What is not downloaded already is downloaded for this print alone:
 * with a time limit (`prepareForPrint` gives up on an image after the same time) and stopped with
 * the print, without touching the downloads of the preview. Their object URLs go with the print
 * document (`revoke`).
 */
export class PrintPictures {
  private readonly urls: string[] = []
  private revoked = false

  constructor(private readonly signal: AbortSignal) {}

  private fetchSignal(): AbortSignal {
    return AbortSignal.any([this.signal, AbortSignal.timeout(IMAGE_TIMEOUT_MS)])
  }

  private keep(blob: Blob): string {
    const url = URL.createObjectURL(blob)
    // a download that ends after the print document went
    if (this.revoked) URL.revokeObjectURL(url)
    else this.urls.push(url)
    return url
  }

  /**
   * The picture of an image: the original when the preview has it already (no extra download,
   * the best quality), else the 1024 px thumbnail of a photo, else the original.
   */
  async image(resource: ResourceModel): Promise<string> {
    this.signal.throwIfAborted()
    const cached = cachedResourceObjectUrl(resource)
    if (cached) {
      try {
        return await cached
      } catch (error) {
        console.warn(`print: the preview's copy of ${resource.name} failed, downloading it`, error)
      }
    }
    if (isPhoto(resource)) {
      try {
        const api = useApi()
        return this.keep(
          await api.getResourceThumbnail(resource.id, PRINT_THUMBNAIL_SIZE, this.fetchSignal()),
        )
      } catch (error) {
        if (this.signal.aborted) throw error
        console.warn(`print: no thumbnail of ${resource.name}, taking the original`, error)
      }
    }
    return this.keep(await useApi().getResourceContent(resource.id, undefined, this.fetchSignal()))
  }

  /** The still of a 3D model, or null when the backend makes none. */
  async still(resource: ResourceModel): Promise<string | null> {
    this.signal.throwIfAborted()
    if (!resource.thumbnail) return null
    const api = useApi()
    return this.keep(
      await api.getResourceThumbnail(resource.id, PRINT_THUMBNAIL_SIZE, this.fetchSignal()),
    )
  }

  revoke(): void {
    this.revoked = true
    for (const url of this.urls) URL.revokeObjectURL(url)
    this.urls.length = 0
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

/**
 * The document that is printed: the page rendered with the preview's and the print stylesheet.
 * The images keep their link in `data-resource-src` and load nothing yet: the browser would ask
 * the app's server for their path. `prepareForPrint` gives them their pictures.
 */
export function printDocumentHtml(text: string, title: string, lang = 'en'): string {
  const template = document.createElement('template')
  template.innerHTML = renderMarkdown(text)
  for (const img of template.content.querySelectorAll('img[src]')) {
    img.setAttribute('data-resource-src', img.getAttribute('src') ?? '')
    img.removeAttribute('src')
  }
  return (
    `<!doctype html><html lang="${escapeHtml(lang)}"><head><meta charset="utf-8">` +
    `<title>${escapeHtml(title)}</title>` +
    `<style>${previewCss}</style><style>${printCss}</style>` +
    `</head><body><article class="markdown-preview">${template.innerHTML}</article></body></html>`
  )
}

export interface PrintPageOptions {
  /** The text of the page, unsynced edits included. */
  text: string
  /** The page title; the browser proposes it as the file name. */
  title: string
  /** The header block; left out without one. */
  header?: PrintHeader
  /** Path of the page in the wiki (`Kitchen/Recipes.md`), for its relative links. */
  pagePath: string
  /** Address of the published wiki, for links to other pages. */
  wikiUrl?: string
  /** The item a link of the page leads to, from the tree. */
  resolve(href: string): ResourceModel | undefined
  /**
   * Asked before the dialog opens when images could not be loaded: print anyway? Without it,
   * the page is printed with boxes in their place.
   */
  confirmMissing?(names: string[]): Promise<boolean>
  /** Stops the print and takes its document away: the page was left. */
  signal?: AbortSignal
}

export interface PrintPageResult extends PrintResult {
  /** False when the user chose not to print (`confirmMissing`). */
  printed: boolean
}

/** The print in progress, or whose dialog is open: one at a time. */
let current: AbortController | null = null

/** The promise, or the signal's reason once it is stopped. */
function untilStopped<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    if (signal.aborted) return stop()
    signal.addEventListener('abort', stop, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

/** Waits for the iframe's document; `srcdoc` loads after the iframe is in the page. */
function frameLoaded(iframe: HTMLIFrameElement, signal: AbortSignal): Promise<Document> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    iframe.addEventListener(
      'load',
      () => {
        signal.removeEventListener('abort', stop)
        const doc = iframe.contentDocument
        if (doc) resolve(doc)
        else reject(new Error('The print document did not load.'))
      },
      { once: true },
    )
  })
}

/**
 * Prints a page from a hidden iframe. Resolves once the browser's dialog was opened (in Chrome,
 * once it is closed again), with the images that could not be loaded. A print that is stopped
 * (`signal`, or the next print) rejects with the signal's reason, an `AbortError`.
 *
 * The iframe stays until the browser says that printing is over (`afterprint`), the next print
 * or the signal: Firefox and Safari return from `print()` while their dialog is still open.
 */
export async function printPage(options: PrintPageOptions): Promise<PrintPageResult> {
  // the print before this one stops, and its iframe goes
  current?.abort()
  const own = new AbortController()
  current = own
  const signal = options.signal ? AbortSignal.any([options.signal, own.signal]) : own.signal

  const iframe = document.createElement('iframe')
  iframe.dataset.testid = 'print-frame'
  iframe.setAttribute('aria-hidden', 'true')
  // the document runs nothing; it may only be printed, and read and changed from here
  iframe.setAttribute('sandbox', 'allow-same-origin allow-modals')
  iframe.tabIndex = -1
  // not `display: none`: some browsers do not print such a frame, or load nothing in it
  iframe.style.cssText =
    'position: fixed; right: 0; bottom: 0; width: 0; height: 0; border: 0; visibility: hidden;'
  iframe.srcdoc = printDocumentHtml(
    options.text,
    options.title,
    document.documentElement.lang || 'en',
  )
  const pictures = new PrintPictures(signal)
  const remove = () => {
    signal.removeEventListener('abort', remove)
    iframe.remove()
    pictures.revoke()
    if (current === own) current = null
  }
  signal.addEventListener('abort', remove, { once: true })
  const loaded = frameLoaded(iframe, signal)
  document.body.append(iframe)
  try {
    const doc = await loaded
    const root = doc.querySelector<HTMLElement>('.markdown-preview')!
    // a stopped print does not wait for its pictures
    const prepared = prepareForPrint(root, {
      resolveImage: async (src) => {
        if (isExternalUrl(src)) return src
        const item = options.resolve(src)
        return item ? pictures.image(item) : null
      },
      modelStill: async (src) => {
        const item = options.resolve(src)
        return item && isModel(item) ? pictures.still(item) : null
      },
      header: options.header,
      wikiUrl: options.wikiUrl,
      pagePath: options.pagePath,
    })
    const result = await untilStopped(prepared, signal)
    doc.title = options.title
    if (result.missingImages.length > 0 && options.confirmMissing) {
      const print = await untilStopped(options.confirmMissing(result.missingImages), signal)
      if (!print) {
        remove()
        return { ...result, printed: false }
      }
    }
    const win = iframe.contentWindow
    if (!win) throw new Error('The print document is gone.')
    win.addEventListener('afterprint', remove, { once: true })
    // Chrome waits in print() until the dialog closes, Firefox and Safari return at once
    win.print()
    return { ...result, printed: true }
  } catch (error) {
    remove()
    throw error
  }
}
