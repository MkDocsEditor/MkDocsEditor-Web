/**
 * "Print / save as PDF…" of a page or a folder (`docs/pdf.md` of the backend, sections 6 and 7):
 * the pages are rendered into a hidden iframe with the print stylesheet, made ready with
 * `prepareForPrint` (`prepareFolderForPrint`), and printed from there; the browser's dialog saves
 * them as PDF or prints them.
 *
 * Load this module lazily (`import()`): it brings the print stylesheet and its fonts, which the
 * app does not need otherwise.
 */
import { useApi } from '@/api'
import type { ResourceModel, TreeItem } from '@/api'
import {
  IMAGE_TIMEOUT_MS,
  prepareFolderForPrint,
  prepareForPrint,
  renderForPrint,
} from '@/markdown/print'
import type { PrintHeader, PrintLinks, PrintResult } from '@/markdown/print'
import previewCss from '@/markdown/preview.css?inline'
import printCss from '@/markdown/print.css?inline'
import { extensionOf, resourceKind } from '@/services/icons'
import { isExternalUrl } from '@/services/linkPath'
import { isModel } from '@/services/models'
import { pendingLabel, placeholderUrl } from '@/services/pendingUploads'
import { cachedResourceObjectUrl, resourceObjectUrl } from '@/services/resourceUrls'
import { trimEndOf } from '@/trim'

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
 * each download with a time limit of `IMAGE_TIMEOUT_MS` (`prepareForPrint` gives a hook time for
 * two, so the original still fits after a thumbnail that failed) and stopped with the print,
 * without touching the downloads of the preview. Their object URLs go with the print
 * document (`revoke`).
 */
export class PrintPictures {
  private readonly urls: string[] = []
  private revoked = false

  /** `signal` stops the downloads, and the print. */
  constructor(
    readonly signal: AbortSignal,
    readonly me?: string,
  ) {}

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
    // another browser still uploads it: the box of the preview, with the same text
    if (resource.pending?.uploader)
      return placeholderUrl(
        resource.name,
        pendingLabel(resource.pending, resource.filesize, undefined, this.me),
      )
    // a file the server does not have yet: from this browser
    if (resource.pending) return resourceObjectUrl(resource)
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
    if (!resource.thumbnail || resource.pending) return null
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

/** A page in its `article.markdown-preview`, from HTML of `renderForPrint`. */
function articleHtml(html: string): string {
  return `<article class="markdown-preview">${html}</article>`
}

/**
 * Loads the fonts of the print stylesheet into the cache of the browser, which keeps them for good
 * (`docker/nginx.conf`): a print without a connection has them.
 */
export async function preloadPrintFonts(): Promise<void> {
  const urls = [...printCss.matchAll(/url\(["']?([^"')]+)["']?\)/g)].map((match) => match[1]!)
  // as fonts, not with `fetch`: the cache may keep the two apart (`Vary: Origin`)
  await Promise.all(urls.map((url) => new FontFace('print', `url("${url}")`).load()))
}

/** The document that is printed: pages with the preview's and the print stylesheet. */
function documentHtml(articles: string[], title: string, lang: string): string {
  return (
    `<!doctype html><html lang="${escapeHtml(lang)}"><head><meta charset="utf-8">` +
    `<title>${escapeHtml(title)}</title>` +
    `<style>${previewCss}</style><style>${printCss}</style>` +
    `</head><body>${articles.join('')}</body></html>`
  )
}

/** The document that is printed for a page: the page in an `article.markdown-preview`. */
export function printDocumentHtml(text: string, title: string, lang = 'en'): string {
  return documentHtml([articleHtml(renderForPrint(text))], title, lang)
}

/** What a print asks before its dialog opens, and how it is stopped. */
interface PrintControl {
  /**
   * Asked before the dialog opens when images could not be loaded: print anyway? Without it,
   * the pages are printed with boxes in their place.
   */
  confirmMissing?(names: string[]): Promise<boolean>
  /** Stops the print and takes its document away: the page was left. */
  signal?: AbortSignal
  /** How many of the `total` pictures are loaded or given up. */
  progress?(done: number, total: number): void
  /**
   * The account id of the signed-in user: a picture it still uploads from another device says
   * "Waiting for upload from you (…)".
   */
  me?: string
}

/** The page elements of a print document, in their order; not those a page's HTML brings. */
function printedArticles(doc: Document): HTMLElement[] {
  return [...doc.body.querySelectorAll<HTMLElement>(':scope > article.markdown-preview')]
}

export interface PrintPageOptions extends PrintControl {
  /** The text of the page, unsynced edits included. */
  text: string
  /** The page title; the browser proposes it as the file name. */
  title: string
  /** The header block; left out without one. */
  header?: PrintHeader
  /** Path of the page in the wiki (`Kitchen/Recipes.md`), for its relative links. */
  pagePath: string
  /** The item a link of the page leads to, from the tree. */
  resolve(href: string): ResourceModel | undefined
  /** The item at a path from the top of the wiki (`Kitchen/Recipes.md`), for links to it. */
  itemAt(path: string): TreeItem | undefined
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
 * Prints `html` from a hidden iframe once `prepare` has made it ready. Resolves once the
 * browser's dialog was opened (in Chrome, once it is closed again), with the images that could
 * not be loaded. A print that is stopped (`signal`, or the next print) rejects with the signal's
 * reason, an `AbortError`.
 *
 * The iframe stays until the browser says that printing is over (`afterprint`), the next print
 * or the signal: Firefox and Safari return from `print()` while their dialog is still open.
 */
async function printFrame(
  html: string,
  title: string,
  prepare: (doc: Document, pictures: PrintPictures) => Promise<PrintResult>,
  control: PrintControl,
): Promise<PrintPageResult> {
  // the print before this one stops, and its iframe goes
  current?.abort()
  const own = new AbortController()
  current = own
  const signal = control.signal ? AbortSignal.any([control.signal, own.signal]) : own.signal

  const iframe = document.createElement('iframe')
  iframe.dataset.testid = 'print-frame'
  iframe.setAttribute('aria-hidden', 'true')
  // the document runs nothing; it may only be printed, and read and changed from here
  iframe.setAttribute('sandbox', 'allow-same-origin allow-modals')
  iframe.tabIndex = -1
  // not `display: none`: some browsers do not print such a frame, or load nothing in it
  iframe.style.cssText =
    'position: fixed; right: 0; bottom: 0; width: 0; height: 0; border: 0; visibility: hidden;'
  iframe.srcdoc = html
  const pictures = new PrintPictures(signal, control.me)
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
    // a stopped print does not wait for its pictures
    const result = await untilStopped(prepare(doc, pictures), signal)
    doc.title = title
    if (result.missingImages.length > 0 && control.confirmMissing) {
      const print = await untilStopped(control.confirmMissing(result.missingImages), signal)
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

/** The hooks of `prepareForPrint` that take the pictures from the tree. */
function pictureHooks(
  pictures: PrintPictures,
  resolve: (href: string) => ResourceModel | undefined,
) {
  return {
    resolveImage: async (src: string) => {
      if (isExternalUrl(src)) return src
      const item = resolve(src)
      return item ? pictures.image(item) : null
    },
    modelStill: async (src: string) => {
      const item = resolve(src)
      return item && isModel(item) ? pictures.still(item) : null
    },
  }
}

/** The address of this web client, e.g. `https://wiki.example.com`. */
function webClientUrl(): string {
  return trimEndOf(`${window.location.origin}${import.meta.env.BASE_URL}`, '/')
}

/**
 * Links to pages and files that are not printed go to them in this web client. A file that is
 * only in this browser (`pending`) has no page there yet.
 */
function linkOptions(itemAt: (path: string) => TreeItem | undefined): PrintLinks {
  return {
    webClientUrl: webClientUrl(),
    linkTarget: (path) => {
      const item = itemAt(path)
      if (item?.type === 'document') return { type: 'document', id: item.id }
      if (item?.type === 'resource' && !item.pending) return { type: 'resource', id: item.id }
      return null
    },
  }
}

function documentLang(): string {
  return document.documentElement.lang || 'en'
}

/** Prints a page from a hidden iframe; see `printFrame`. */
export function printPage(options: PrintPageOptions): Promise<PrintPageResult> {
  const html = printDocumentHtml(options.text, options.title, documentLang())
  return printFrame(
    html,
    options.title,
    (doc, pictures) =>
      prepareForPrint(printedArticles(doc)[0]!, {
        ...pictureHooks(pictures, options.resolve),
        ...linkOptions(options.itemAt),
        header: options.header,
        pagePath: options.pagePath,
        onProgress: options.progress,
        signal: pictures.signal,
      }),
    options,
  )
}

/** A page of a folder print. */
export interface FolderPrintPage {
  /** Its text, unsynced edits included. */
  text: string
  /** The text rendered with `renderForPrint` already; rendered here without. */
  html?: string
  /** Its header block; `path` is where its relative links start from. */
  header: PrintHeader
}

export interface PrintFolderOptions extends PrintControl {
  /** The contents page: the folder's name (also the proposed file name), path and id. */
  folder: PrintHeader
  /** The pages in the order they are printed. */
  pages: FolderPrintPage[]
  /** The item at a path from the top of the wiki (`/Kitchen/garden.jpg`), from the tree. */
  resolve(href: string): ResourceModel | undefined
  /** The item at a path from the top of the wiki (`Kitchen/Recipes.md`), for links to it. */
  itemAt(path: string): TreeItem | undefined
}

/** Prints several pages as one document, after a contents page; see `printFrame`. */
export function printFolder(options: PrintFolderOptions): Promise<PrintPageResult> {
  const articles = options.pages.map((page) => articleHtml(page.html ?? renderForPrint(page.text)))
  const html = documentHtml(articles, options.folder.title, documentLang())
  return printFrame(
    html,
    options.folder.title,
    (doc, pictures) => {
      const roots = printedArticles(doc)
      return prepareFolderForPrint({
        ...pictureHooks(pictures, options.resolve),
        ...linkOptions(options.itemAt),
        folder: options.folder,
        pages: options.pages.map((page, index) => ({ root: roots[index]!, header: page.header })),
        onProgress: options.progress,
        signal: pictures.signal,
      })
    },
    options,
  )
}
