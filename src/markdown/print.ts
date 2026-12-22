/**
 * Gets a rendered page ready for printing (`docs/pdf.md` of the backend, section 4), for the web
 * client and the Android app (`window.MkDocsRenderer.prepareForPrint` of the renderer bundle).
 * `print.css` holds the look; this does what CSS cannot. Where the pictures come from is left to
 * the client, through the hooks of `PrintOptions`, and so is which page or file a link leads to.
 *
 * Links in the print go to the web client (`PrintLinks`): the header to the printed page, links to
 * pages and files that are not printed to their page there, by id. Links between the pages of a
 * folder print stay inside the document.
 */
import { renderMarkdown } from './render'
import { trimEndOf } from '@/trim'

/** The header block above the page: title, then path, last change and address in small print. */
export interface PrintHeader {
  /** The page name as MkDocs shows it. */
  title: string
  /** Path of the page in the wiki, e.g. `Kitchen/Recipes.md`. */
  path: string
  /** Last change, an ISO 8601 time (the document's `modtime`), shown as a date. */
  changed?: string
  /**
   * The id of the page; for the contents page of a folder print the id of the folder (section).
   * With `webClientUrl`, the header prints the page's address in the web client and links there:
   * `<webClientUrl>/document/<id>` (`<webClientUrl>/section/<id>` for the folder). Without
   * either, the header has no address.
   */
  id?: string
}

/** A page or file of the wiki that a link leads to, by its id in the tree. */
export interface PrintLinkTarget {
  /** `document` for a page, `resource` for a file. */
  type: 'document' | 'resource'
  id: string
}

/**
 * Where the links of a print go. A link to a page or file of the wiki that is not printed points
 * to it in the web client: `<webClientUrl>/document/<id>` or `<webClientUrl>/resource/<id>`,
 * without the link's fragment (the web client opens a page at its top). Without `webClientUrl`,
 * or when `linkTarget` finds nothing, the link loses its address and keeps its text.
 */
export interface PrintLinks {
  /**
   * Address of the web client, e.g. `https://wiki.example.com` (a trailing slash is fine). The
   * web client passes its own address; the Android app the server's `webClientUrl`.
   */
  webClientUrl?: string
  /**
   * The page or file at `path`, or null when the wiki has none. `path` is from the top of the
   * wiki and decoded, without query and fragment, as `PrintHeader.path`: `Kitchen/Recipes.md`,
   * `Kitchen/manual.pdf`. A link to a folder (`Kitchen/`) asks for `Kitchen.md`,
   * `Kitchen/index.md` and `Kitchen/README.md` in turn, as MkDocs resolves it. Synchronous;
   * only called with `webClientUrl`. An error counts as null.
   */
  linkTarget?(path: string): PrintLinkTarget | null
}

export interface PrintOptions extends PrintLinks {
  /**
   * The picture to show for an image of the text: a URL the document can load, or null when
   * there is none (offline and never downloaded). `src` is the image's link as the text has it:
   * its `data-resource-src` when the client held the `src` back, else its `src`. Called for
   * every image, also for web addresses; the identity is fine where the document loads `src`
   * itself (Android's request interception).
   */
  resolveImage(src: string): Promise<string | null>
  /** A still of a 3D model (`.stl`, `.scad`) to show in place of its viewer, or null. */
  modelStill(src: string): Promise<string | null>
  /** The header block; left out when not given. Its title also goes into the page footer. */
  header?: PrintHeader
  /**
   * Path of the page in the wiki (`Kitchen/Recipes.md`), which relative links start from.
   * Defaults to the header's path.
   */
  pagePath?: string
  /** How many of the `total` pictures are loaded or given up, after each one. */
  onProgress?(done: number, total: number): void
  /**
   * Stops the print: no more pictures are asked for, and the promise rejects with the signal's
   * reason (an `AbortError`) once the pictures under way are done or given up.
   */
  signal?: AbortSignal
}

export interface PrintResult {
  /** The alt texts (else the file names) of the images that could not be loaded. */
  missingImages: string[]
}

/**
 * How long a picture may take to load and decode once its hook gave its URL, and how long each
 * download of a hook may take. A stalled download must not keep the print from starting.
 */
export const IMAGE_TIMEOUT_MS = 30_000

/**
 * How long the hook of a picture (`resolveImage`, `modelStill`) may take before the picture counts
 * as missing: time for two downloads, so a client can fall back to the original when the
 * thumbnail fails or takes too long.
 */
export const RESOLVE_TIMEOUT_MS = 2 * IMAGE_TIMEOUT_MS

/** How long the fonts may take to load; the print then uses a fallback font. */
export const FONT_TIMEOUT_MS = 10_000

/**
 * Pictures that load at the same time. The rest wait for a free slot, and their deadline starts
 * with it: the backend renders thumbnails two at a time, so 200 photos at once would mostly time
 * out while they wait.
 */
export const IMAGE_CONCURRENCY = 4

/** Resolves with `fallback` when the promise takes longer than `ms`. */
function withDeadline<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)))
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

/** The font families of `print.css`, loaded before printing. */
const PRINT_FONTS = ['MkDocs Print Sans', 'MkDocs Print Mono']

const MODEL_EXTENSIONS = ['stl', 'scad']

/** A link with a scheme (`https:`, `mailto:`, `data:`) or protocol relative: not into the wiki. */
function isExternal(href: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')
}

/** The path part of a link, without query and fragment, decoded where possible. */
function linkPath(href: string): string {
  const end = href.search(/[?#]/)
  const path = end < 0 ? href : href.slice(0, end)
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

function fileName(src: string): string {
  return linkPath(src).split('/').filter(Boolean).pop() ?? src
}

function extensionOf(src: string): string {
  const name = fileName(src)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/**
 * Resolves a relative link of a page at `pagePath` to a path in the wiki, as MkDocs does: from
 * the page's folder, `/` from the top of the wiki. Null when it leaves the wiki.
 */
export function resolveWikiPath(pagePath: string, href: string): string | null {
  const path = linkPath(href)
  const parts = path.startsWith('/') ? [] : pagePath.split('/').slice(0, -1)
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) return null
      parts.pop()
    } else parts.push(part)
  }
  return parts.join('/')
}

/**
 * The paths a link to something in the wiki may lead to, in the order MkDocs tries them: a page
 * or file at its path, a folder address (`Page/`) as `Page.md`, `Page/index.md` or
 * `Page/README.md`. Empty when the link leaves the wiki.
 */
function linkCandidates(pagePath: string, href: string): string[] {
  const path = resolveWikiPath(pagePath, href)
  if (path === null) return []
  if (/\.md$/i.test(path)) return [path]
  if (!linkPath(href).endsWith('/') && path !== '') return [path]
  const prefix = path ? `${path}/` : ''
  return [...(path ? [`${path}.md`] : []), `${prefix}index.md`, `${prefix}README.md`]
}

/** The address of a page, file or folder in the web client. */
function webClientAddress(webClientUrl: string, type: string, id: string): string {
  return `${trimEndOf(webClientUrl, '/')}/${type}/${encodeURIComponent(id)}`
}

/** Where a link to something in the wiki goes in the web client, or null; see `PrintLinks`. */
export function webClientLink(links: PrintLinks, pagePath: string, href: string): string | null {
  const { webClientUrl, linkTarget } = links
  if (!webClientUrl || !linkTarget) return null
  for (const path of linkCandidates(pagePath, href)) {
    let target: PrintLinkTarget | null
    try {
      target = linkTarget(path)
    } catch (error) {
      console.warn(`prepareForPrint: linkTarget failed for ${path}`, error)
      target = null
    }
    if (target) return webClientAddress(webClientUrl, target.type, target.id)
  }
  return null
}

/** Attributes that make a document load a picture, and where `holdImagesForPrint` keeps them. */
const HELD_ATTRIBUTES: [selector: string, attribute: string, kept: string][] = [
  ['img[src]', 'src', 'data-resource-src'],
  ['img[srcset]', 'srcset', 'data-resource-srcset'],
  // a `<picture>` would take its source over the image's `src`
  ['source[srcset]', 'srcset', 'data-resource-srcset'],
  ['video[poster]', 'poster', 'data-resource-poster'],
  // videos and sounds do not print, but would load their files
  ['video[src]', 'src', 'data-resource-src'],
  ['audio[src]', 'src', 'data-resource-src'],
  ['source[src]', 'src', 'data-resource-src'],
  ['track[src]', 'src', 'data-resource-src'],
]

/**
 * HTML for printing, with the images held back: their link moves to `data-resource-src`, so
 * nothing loads before `prepareForPrint` (`prepareFolderForPrint`) gives them their pictures.
 * Otherwise the document would load them on its own, from where it is (the app, Android's made-up
 * origin), relative to the wrong folder in a folder print. `srcset` (of images and of the sources
 * of a `<picture>`), the `poster` of a video and the files of videos and sounds are held back
 * too, and never given back: the image prints with the picture of its `src`, a video without a
 * poster.
 */
export function holdImagesForPrint(html: string): string {
  // the content of a template is inert: nothing loads while it is parsed
  const template = document.createElement('template')
  template.innerHTML = html
  for (const [selector, attribute, kept] of HELD_ATTRIBUTES) {
    for (const element of template.content.querySelectorAll(selector)) {
      element.setAttribute(kept, element.getAttribute(attribute) ?? '')
      element.removeAttribute(attribute)
    }
  }
  return template.innerHTML
}

/** A page rendered for printing: `renderMarkdown`, with the images held back. */
export function renderForPrint(source: string): string {
  return holdImagesForPrint(renderMarkdown(source))
}

/** The pictures a page prints with (its images and 3D models), in HTML of `renderForPrint`. */
export function countPrintImages(html: string): number {
  const template = document.createElement('template')
  template.innerHTML = html
  return template.content.querySelectorAll('img').length
}

/** Opens collapsible admonitions: CSS cannot. */
function openDetails(root: HTMLElement): void {
  for (const details of root.querySelectorAll('details')) details.open = true
}

/**
 * Links to other pages and files of the wiki: to their page in the web client (`PrintLinks`),
 * else plain text. The address they had would point into the client (Android's made-up origin,
 * the web app). `inside` gives the place in the printed document of a link to a page that is
 * printed too.
 */
function rewriteLinks(
  root: HTMLElement,
  links: PrintLinks,
  pagePath: string,
  inside?: (href: string) => string | null,
): void {
  for (const anchor of root.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const href = anchor.dataset.wikiHref ?? anchor.getAttribute('href') ?? ''
    if (!href || href.startsWith('#')) continue
    const place = isExternal(href) ? null : (inside?.(href) ?? null)
    if (place) {
      anchor.setAttribute('href', place)
      continue
    }
    if (isExternal(href)) {
      // the address is printed after the text, unless the text is the address
      const text = anchor.textContent?.trim() ?? ''
      if (text === href || text === href.replace(/^[a-z]+:\/\//i, '').replace(/\/$/, ''))
        anchor.classList.add('print-url-shown')
      continue
    }
    const url = webClientLink(links, pagePath, href)
    if (url) {
      anchor.setAttribute('href', url)
      anchor.classList.add('print-wiki-link')
    } else {
      anchor.removeAttribute('href')
    }
  }
}

/** A box in place of a picture that could not be loaded; CSS cannot write on a failed image. */
function missingBox(doc: Document, name: string, reason: string): HTMLElement {
  const box = doc.createElement('span')
  box.className = 'print-image-missing'
  const label = doc.createElement('span')
  label.className = 'print-image-missing__name'
  label.textContent = name
  box.append(label, reason)
  return box
}

/** Resolves when the image has loaded (true) or failed (false); `showImage` sets the deadline. */
function loaded(img: HTMLImageElement): Promise<boolean> {
  if (img.complete && img.getAttribute('src')) {
    // an SVG without a size has no natural width; decoding tells a broken image apart
    if (typeof img.decode !== 'function') return Promise.resolve(img.naturalWidth > 0)
    return img.decode().then(
      () => true,
      () => false,
    )
  }
  return new Promise((resolve) => {
    const done = (ok: boolean) => {
      img.removeEventListener('load', onLoad)
      img.removeEventListener('error', onError)
      resolve(ok)
    }
    const onLoad = () => done(true)
    const onError = () => done(false)
    img.addEventListener('load', onLoad)
    img.addEventListener('error', onError)
  })
}

/**
 * Loads the picture of an image of the text; false when there is none. The hook has
 * `RESOLVE_TIMEOUT_MS`, loading and decoding then `IMAGE_TIMEOUT_MS` of their own.
 */
async function showImage(
  img: HTMLImageElement,
  src: string,
  url: () => Promise<string | null>,
): Promise<boolean> {
  let resolved: string | null
  try {
    resolved = await withDeadline(url(), RESOLVE_TIMEOUT_MS, null)
  } catch (error) {
    console.warn(`prepareForPrint: no picture for ${src}`, error)
    resolved = null
  }
  if (!resolved) return false
  img.loading = 'eager'
  if (img.getAttribute('src') !== resolved) img.setAttribute('src', resolved)
  return withDeadline(loaded(img), IMAGE_TIMEOUT_MS, false)
}

/** Loads one image of the text, a model as its still; its name when it failed, with a box. */
async function loadImage(
  img: HTMLImageElement,
  options: Pick<PrintOptions, 'resolveImage' | 'modelStill'>,
): Promise<string | null> {
  const doc = img.ownerDocument
  const src = img.dataset.resourceSrc ?? img.getAttribute('src') ?? ''
  const name = img.alt.trim() || fileName(src)
  const model = MODEL_EXTENSIONS.includes(extensionOf(src)) && !isExternal(src)
  if (model) {
    // the still stands in for the viewer, with the file name below it
    const figure = doc.createElement('figure')
    figure.className = 'print-model'
    const still = doc.createElement('img')
    still.alt = img.alt
    for (const attr of ['width', 'height']) {
      const value = img.getAttribute(attr)
      if (value) still.setAttribute(attr, value)
    }
    const caption = doc.createElement('figcaption')
    caption.textContent = fileName(src)
    figure.append(still, caption)
    img.replaceWith(figure)
    if (await showImage(still, src, () => options.modelStill(src))) return null
    figure.replaceWith(missingBox(doc, name, 'Picture of the 3D model not available'))
    return name
  }
  if (await showImage(img, src, () => options.resolveImage(src))) return null
  img.replaceWith(missingBox(doc, name, 'Image not available'))
  return name
}

/**
 * Loads every image, models as stills, `IMAGE_CONCURRENCY` at a time: an image's hook is called
 * when its slot is free, and its deadline starts then. The names of those that failed, in their
 * order, each with a box in its place.
 */
async function loadImages(
  images: HTMLImageElement[],
  options: Pick<PrintOptions, 'resolveImage' | 'modelStill' | 'onProgress' | 'signal'>,
): Promise<string[]> {
  const names: (string | null)[] = new Array<string | null>(images.length).fill(null)
  let next = 0
  let done = 0
  options.onProgress?.(0, images.length)
  const signal = options.signal
  // rejects once the print is stopped: a hook that ignores the signal must not hold it up
  let onAbort = () => {}
  const stopped = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal?.reason)
  })
  stopped.catch(() => undefined)
  signal?.addEventListener('abort', onAbort, { once: true })
  const worker = async () => {
    // a stopped print asks for no more pictures
    while (next < images.length && !signal?.aborted) {
      const index = next++
      const loading = loadImage(images[index]!, options)
      names[index] = signal ? await Promise.race([loading, stopped]) : await loading
      options.onProgress?.(++done, images.length)
    }
  }
  try {
    signal?.throwIfAborted()
    await Promise.all(Array.from({ length: Math.min(IMAGE_CONCURRENCY, images.length) }, worker))
    signal?.throwIfAborted()
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
  return names.filter((name): name is string => name !== null)
}

/** Loads the print fonts, which the screen never asks for, and waits for all fonts. */
async function loadFonts(doc: Document): Promise<void> {
  const ready = await withDeadline(
    fontsLoaded(doc).then(() => true),
    FONT_TIMEOUT_MS,
    false,
  )
  // the print then uses a fallback font
  if (!ready) console.warn(`prepareForPrint: the fonts took longer than ${FONT_TIMEOUT_MS} ms`)
}

async function fontsLoaded(doc: Document): Promise<void> {
  const fonts = doc.fonts as FontFaceSet | undefined
  if (!fonts) return
  const faces: FontFace[] = []
  fonts.forEach((face) => {
    if (PRINT_FONTS.includes(face.family.replace(/^["']|["']$/g, ''))) faces.push(face)
  })
  await Promise.all(
    faces.map((face) =>
      face.load().catch((error: unknown) => {
        // the print then uses a fallback font
        console.warn(`prepareForPrint: font ${face.family} did not load`, error)
      }),
    ),
  )
  await fonts.ready
}

function formatDate(iso: string, doc: Document): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const locale = doc.documentElement.lang || undefined
  return date.toLocaleDateString(locale, { year: 'numeric', month: 'long', day: 'numeric' })
}

/** The text of a heading without its permalink. */
function headingText(heading: Element): string {
  const copy = heading.cloneNode(true) as Element
  for (const extra of copy.querySelectorAll('.headerlink, .md-status')) extra.remove()
  return copy.textContent?.trim() ?? ''
}

/**
 * The heading the page starts with, when it says the title: it moves into the header block, so
 * the title is not printed twice. Only the front matter's warning and tags may come before it.
 */
function leadingTitle(root: HTMLElement, title: string): HTMLElement | null {
  for (const child of root.children) {
    if (child.matches('h1, h2'))
      return headingText(child) === title.trim() ? (child as HTMLElement) : null
    if (!child.matches('.md-meta-error, .md-tags')) return null
  }
  return null
}

/** `url`: the address the header prints and links to, if any. */
function addHeader(root: HTMLElement, header: PrintHeader, url: string | null): void {
  const doc = root.ownerDocument
  const block = doc.createElement('header')
  block.className = 'print-header'
  let title = leadingTitle(root, header.title)
  if (!title) {
    title = doc.createElement('h1')
    title.textContent = header.title
  }
  title.classList.add('print-header__title')
  const meta = doc.createElement('p')
  meta.className = 'print-header__meta'
  const part = (text: string, href?: string) => {
    const span = doc.createElement('span')
    if (href) {
      const link = doc.createElement('a')
      link.href = href
      link.textContent = text
      link.className = 'print-url-shown'
      span.append(link)
    } else span.textContent = text
    meta.append(span)
  }
  if (header.path) part(header.path)
  if (header.changed) part(`Last changed ${formatDate(header.changed, doc)}`)
  if (url) part(url, url)
  block.append(title)
  if (meta.childElementCount > 0) block.append(meta)
  root.prepend(block)
}

/**
 * A CSS string of any text: every character but letters and digits as a hex escape, so that no
 * title ends the string or the rule (a quote, a backslash, a line break, also a form feed).
 */
export function cssString(text: string): string {
  let escaped = ''
  for (const char of text.replace(/[\n\r\f]+/g, ' ')) {
    escaped += /^[A-Za-z0-9]$/.test(char) ? char : `\\${char.codePointAt(0)!.toString(16)} `
  }
  return `"${escaped}"`
}

/** The rule of a page footer with `title`, in the look of the page number of `print.css`. */
function footerRule(page: string, title: string): string {
  return (
    `@page ${page} { @bottom-left { content: ${cssString(title)}; ` +
    `font-family: 'MkDocs Print Sans', sans-serif; font-size: 9pt; color: #5f6368; } }`
  )
}

/** The page title in the footer of every page; CSS cannot know it. */
function addFooterTitle(doc: Document, title: string): void {
  const style = doc.createElement('style')
  style.dataset.print = 'footer'
  style.textContent = `@media print { ${footerRule('', title)} }`
  doc.head.append(style)
}

/**
 * Gets a rendered page ready for printing, in place: opens collapsible admonitions, rewrites the
 * links to other wiki pages, adds the header block, loads every image (3D models as stills) and
 * the print fonts. Images that cannot be loaded become a box with their name.
 *
 * `root` is the element with the class `markdown-preview` that holds the page, in the document
 * that is printed. Resolves when all images have loaded or failed and the fonts are ready; then
 * the client calls `print()`. Call it once per rendered page.
 */
export async function prepareForPrint(
  root: HTMLElement,
  options: PrintOptions,
): Promise<PrintResult> {
  const doc = root.ownerDocument
  openDetails(root)
  rewriteLinks(root, options, options.pagePath ?? options.header?.path ?? '')
  if (options.header) {
    addHeader(root, options.header, headerAddress(options, 'document', options.header))
    addFooterTitle(doc, options.header.title)
  }
  const images = [...root.querySelectorAll<HTMLImageElement>('img')]
  const [missingImages] = await Promise.all([loadImages(images, options), loadFonts(doc)])
  return { missingImages }
}

/** The address of the header: the page (folder) in the web client, or null. */
function headerAddress(
  links: PrintLinks,
  type: 'document' | 'section',
  header: PrintHeader,
): string | null {
  return links.webClientUrl && header.id
    ? webClientAddress(links.webClientUrl, type, header.id)
    : null
}

/** One page of a folder print. */
export interface PrintFolderPage {
  /** The element with the class `markdown-preview` that holds the page, in the printed document. */
  root: HTMLElement
  /** The page's header block. Its `path` is where the relative links of the page start from. */
  header: PrintHeader
}

export interface PrintFolderOptions extends PrintLinks {
  /**
   * As for a page, but relative links of images arrive as paths from the top of the wiki
   * (`/Kitchen/garden.jpg`, encoded like a URL): the pages come from different folders. Hold the
   * `src` of the images back until then (`data-resource-src`), else the document loads them
   * from the wrong folder.
   */
  resolveImage(src: string): Promise<string | null>
  /** A still of a 3D model, its link as for `resolveImage`. */
  modelStill(src: string): Promise<string | null>
  /**
   * The contents page: the folder's name as `title`, its `path` (`""` for the whole wiki), and
   * the folder's (section's) id as `id`, for its address in the web client.
   */
  folder: PrintHeader
  /** The pages in the order they are printed, each in its own element. */
  pages: PrintFolderPage[]
  /** How many of the `total` pictures of all pages are loaded or given up, after each one. */
  onProgress?(done: number, total: number): void
  /** Stops the print, as for a page. */
  signal?: AbortSignal
}

/** The place of page `n` (from 1) in a folder print: also its anchor and the name of its pages. */
function pageId(n: number): string {
  return `print-page-${n}`
}

/** An id of page `n` in a folder print; the pages' ids (headings, footnotes) would clash. */
function pageScopedId(n: number, id: string): string {
  return `p${n}-${id}`
}

/** A path of the wiki as a link: every part encoded, from the top of the wiki. */
function wikiLink(path: string): string {
  return (
    '/' +
    path
      .split('/')
      .map((part) => encodeURIComponent(part))
      .join('/')
  )
}

/** Gives every id of page `n` its prefix, also in the page's links to its own places. */
function scopeIds(root: HTMLElement, n: number): void {
  for (const element of root.querySelectorAll('[id]')) element.id = pageScopedId(n, element.id)
  for (const anchor of root.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) {
    const id = anchor.getAttribute('href')!.slice(1)
    if (id) anchor.setAttribute('href', `#${pageScopedId(n, decodeFragment(id))}`)
  }
}

function decodeFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment)
  } catch {
    return fragment
  }
}

/** Relative image links of a page as paths from the top of the wiki; see `PrintFolderOptions`. */
function rootImageLinks(root: HTMLElement, pagePath: string): void {
  for (const img of root.querySelectorAll<HTMLImageElement>('img')) {
    const attr = img.dataset.resourceSrc !== undefined ? 'data-resource-src' : 'src'
    const src = img.getAttribute(attr) ?? ''
    if (!src || isExternal(src) || src.startsWith('/')) continue
    const path = resolveWikiPath(pagePath, src)
    // a link out of the wiki has no picture; resolveImage says so
    if (path !== null) img.setAttribute(attr, wikiLink(path))
  }
}

/**
 * The page a link leads to in a folder print, as MkDocs resolves it: `Page.md`, or a folder
 * address (`Page/`) for `Page.md`, `Page/index.md` or `Page/README.md`.
 */
function printedPage(pages: Map<string, number>, pagePath: string, href: string): number | null {
  for (const candidate of linkCandidates(pagePath, href)) {
    const n = pages.get(candidate)
    if (n !== undefined) return n
  }
  return null
}

/** The contents page: the folder's header, then the page titles with their path as links. */
function contentsPage(doc: Document, options: PrintFolderOptions): HTMLElement {
  const nav = doc.createElement('nav')
  nav.className = 'markdown-preview print-contents'
  const list = doc.createElement('ol')
  list.className = 'print-contents__list'
  options.pages.forEach((page, index) => {
    const item = doc.createElement('li')
    const link = doc.createElement('a')
    link.href = `#${pageId(index + 1)}`
    link.textContent = page.header.title
    const path = doc.createElement('span')
    path.className = 'print-contents__path'
    path.textContent = page.header.path
    item.append(link, path)
    list.append(item)
  })
  nav.append(list)
  addHeader(nav, options.folder, headerAddress(options, 'section', options.folder))
  return nav
}

/**
 * Gets several rendered pages ready to be printed as one document (`docs/pdf.md` of the backend,
 * section 7): a contents page first, then every page on a new sheet with its header block and its
 * title in the footer. Links between the printed pages lead to their place in the document;
 * links to other pages are rewritten as `prepareForPrint` does. Otherwise as `prepareForPrint`.
 *
 * The contents page goes before the first page's element. Call it once per document, with the
 * pages' elements in the order they are printed.
 */
export async function prepareFolderForPrint(options: PrintFolderOptions): Promise<PrintResult> {
  const first = options.pages[0]
  if (!first) throw new RangeError('A folder print needs at least one page.')
  const doc = first.root.ownerDocument
  const paths = new Map(options.pages.map((page, index) => [page.header.path, index + 1]))
  const footers = [footerRule('print-contents', options.folder.title)]
  const placement = ['.print-contents { page: print-contents; }']
  options.pages.forEach((page, index) => {
    const n = index + 1
    const { root, header } = page
    scopeIds(root, n)
    root.id = pageId(n)
    root.classList.add('print-page')
    openDetails(root)
    rewriteLinks(root, options, header.path, (href) => {
      const target = printedPage(paths, header.path, href)
      if (target === null) return null
      const hash = href.indexOf('#')
      const fragment = hash < 0 ? '' : href.slice(hash + 1)
      return `#${fragment ? pageScopedId(target, decodeFragment(fragment)) : pageId(target)}`
    })
    rootImageLinks(root, header.path)
    addHeader(root, header, headerAddress(options, 'document', header))
    footers.push(footerRule(pageId(n), header.title))
    placement.push(`#${pageId(n)} { page: ${pageId(n)}; }`)
  })
  first.root.before(contentsPage(doc, options))
  const style = doc.createElement('style')
  style.dataset.print = 'footer'
  // a page of its own name per printed page carries its title (Chromium 131 and later)
  style.textContent = `@media print { ${footers.join(' ')} ${placement.join(' ')} }`
  doc.head.append(style)

  // one queue for the pictures of all pages, in their order
  const images = options.pages.flatMap((page) => [
    ...page.root.querySelectorAll<HTMLImageElement>('img'),
  ])
  const [missingImages] = await Promise.all([loadImages(images, options), loadFonts(doc)])
  return { missingImages }
}
