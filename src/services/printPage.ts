/**
 * "Print / save as PDF…" of a page (`docs/pdf.md` of the backend, section 6): the page is
 * rendered into a hidden iframe with the print stylesheet, made ready with `prepareForPrint`,
 * and printed from there; the browser's dialog saves it as PDF or prints it.
 *
 * Load this module lazily (`import()`): it brings the print stylesheet and its fonts, which the
 * app does not need otherwise.
 */
import type { ResourceModel } from '@/api'
import { prepareForPrint } from '@/markdown/print'
import type { PrintHeader, PrintResult } from '@/markdown/print'
import previewCss from '@/markdown/preview.css?inline'
import printCss from '@/markdown/print.css?inline'
import { renderMarkdown } from '@/markdown/render'
import { extensionOf, resourceKind } from '@/services/icons'
import { isExternalUrl } from '@/services/linkPath'
import { isModel } from '@/services/models'
import { cachedResourceObjectUrl, resourceObjectUrl } from '@/services/resourceUrls'
import { modelStillUrl, thumbnailUrl } from '@/services/thumbnails'

/** The largest thumbnail of the backend: about 150 dpi across the text width of A4. */
export const PRINT_THUMBNAIL_SIZE = 1024

/** How long the iframe stays when the browser does not say that printing is over. */
const REMOVE_AFTER_MS = 60_000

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
 * The picture of an image for the print: the original when it is downloaded already (no extra
 * download, the best quality), else the 1024 px thumbnail of a photo, else the original.
 */
export function printImageUrl(resource: ResourceModel): Promise<string> {
  const cached = cachedResourceObjectUrl(resource)
  if (cached) return cached
  // falls back to the original when the thumbnail fails
  if (isPhoto(resource)) return thumbnailUrl(resource, PRINT_THUMBNAIL_SIZE)!
  return resourceObjectUrl(resource)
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
  /** Told before the dialog opens: the images that could not be loaded. */
  onMissingImages?(names: string[]): void
}

let current: HTMLIFrameElement | null = null

/** Waits for the iframe's document; `srcdoc` loads after the iframe is in the page. */
function frameLoaded(iframe: HTMLIFrameElement): Promise<Document> {
  return new Promise((resolve, reject) => {
    iframe.addEventListener(
      'load',
      () => {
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
 * once it is closed again), with the images that could not be loaded.
 */
export async function printPage(options: PrintPageOptions): Promise<PrintResult> {
  current?.remove()
  const iframe = document.createElement('iframe')
  current = iframe
  iframe.dataset.testid = 'print-frame'
  iframe.setAttribute('aria-hidden', 'true')
  iframe.tabIndex = -1
  // not `display: none`: some browsers do not print such a frame, or load nothing in it
  iframe.style.cssText =
    'position: fixed; right: 0; bottom: 0; width: 0; height: 0; border: 0; visibility: hidden;'
  iframe.srcdoc = printDocumentHtml(
    options.text,
    options.title,
    document.documentElement.lang || 'en',
  )
  const loaded = frameLoaded(iframe)
  document.body.append(iframe)
  try {
    const doc = await loaded
    const root = doc.querySelector<HTMLElement>('.markdown-preview')!
    const result = await prepareForPrint(root, {
      resolveImage: async (src) => {
        if (isExternalUrl(src)) return src
        const item = options.resolve(src)
        return item ? printImageUrl(item) : null
      },
      modelStill: async (src) => {
        const item = options.resolve(src)
        return item && isModel(item) ? (modelStillUrl(item, PRINT_THUMBNAIL_SIZE) ?? null) : null
      },
      header: options.header,
      wikiUrl: options.wikiUrl,
      pagePath: options.pagePath,
    })
    doc.title = options.title
    if (result.missingImages.length > 0) options.onMissingImages?.(result.missingImages)
    const win = iframe.contentWindow!
    const remove = () => {
      iframe.remove()
      if (current === iframe) current = null
    }
    win.addEventListener('afterprint', remove, { once: true })
    // Chrome waits in print() until the dialog closes, Firefox and Safari return at once
    win.print()
    setTimeout(remove, REMOVE_AFTER_MS)
    return result
  } catch (error) {
    iframe.remove()
    if (current === iframe) current = null
    throw error
  }
}
