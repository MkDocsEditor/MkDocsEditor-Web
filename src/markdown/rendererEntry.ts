/**
 * Entry point of the standalone renderer (`npm run build:preview`), which the Android app ships
 * as an asset for its offline preview. It only sets this global and touches nothing else.
 *
 * `window.MkDocsRenderer`:
 * - `renderMarkdown(source)`: sanitized HTML of a page, `renderPage(source)` also its meta data,
 *   `parseFrontMatter(source)` the front matter alone.
 * - `prepareForPrint(root, options)`: gets the rendered page in `root` (the element with the
 *   class `markdown-preview`) ready for printing and resolves with `{ missingImages }` when it
 *   may be printed. See `print.ts` for the options and `docs/pdf.md` of the backend. A hook
 *   (`resolveImage`, `modelStill`) has 60 s per picture, time for a thumbnail and the original
 *   after it; the picture then has 30 s to load. `signal` (an `AbortSignal`) stops the print: no
 *   more pictures are asked for, and the promise rejects with an `AbortError` at once, also while
 *   hooks that ignore the signal are still running. Links go to the web client (`PrintLinks` in
 *   `print.ts`): with `webClientUrl` (the server's `webClientUrl`), the header links to
 *   `<webClientUrl>/document/<header.id>`, and a link to a page or file that is not printed to
 *   `<webClientUrl>/document/<id>` (`/resource/<id>`), where `linkTarget(path)` gives
 *   `{ type: 'document' | 'resource', id }` for a path from the top of the wiki
 *   (`Kitchen/Recipes.md`, decoded) or null. Without them such links keep only their text.
 * - `renderForPrint(source)`: `renderMarkdown` for the print template, with the images held
 *   back (their link in `data-resource-src`; `srcset`, video posters and the files of videos and
 *   sounds are dropped): nothing loads before `prepareForPrint` gives them their pictures. Use
 *   it for printing, above all for a folder, where the pages' images would load relative to the
 *   wrong folder.
 * - `prepareFolderForPrint(options)`: the same for several rendered pages printed as one
 *   document (a folder): adds a contents page before the first, puts every page on a new sheet
 *   and turns the links between them into links inside the document. Each page sits in an
 *   element of its own with the class `markdown-preview`; the images' relative links arrive at
 *   `resolveImage` as paths from the top of the wiki (`/Kitchen/garden.jpg`). The pictures load
 *   four at a time; `onProgress(done, total)` follows them, `signal` stops them. Links as for a
 *   page; the contents page links to `<webClientUrl>/section/<folder.id>`.
 *
 * Files in `dist-preview/`:
 * - `mkdocs-renderer.js`: this script, with no imports.
 * - `mkdocs-renderer.css`: `preview.css`, the look of a rendered page. Every preview loads it.
 * - `mkdocs-renderer-print.css`: `print.css`, the look on paper (`@media print`), with the fonts
 *   Noto Sans and Noto Sans Mono inlined, about 0.5 MB. Only the print template loads it, next
 *   to `mkdocs-renderer.css`. The fonts are under the SIL Open Font License 1.1: an app that
 *   ships this file ships their licence text too, the `LICENSE` of the npm packages
 *   `@fontsource/noto-sans` and `@fontsource/noto-sans-mono`.
 */
import './preview.css'
import { parseFrontMatter } from './frontMatter'
import { prepareFolderForPrint, prepareForPrint, renderForPrint } from './print'
import { renderMarkdown, renderPage } from './render'

declare global {
  interface Window {
    MkDocsRenderer: {
      renderMarkdown: typeof renderMarkdown
      renderPage: typeof renderPage
      parseFrontMatter: typeof parseFrontMatter
      prepareForPrint: typeof prepareForPrint
      prepareFolderForPrint: typeof prepareFolderForPrint
      renderForPrint: typeof renderForPrint
    }
  }
}

window.MkDocsRenderer = {
  renderMarkdown,
  renderPage,
  parseFrontMatter,
  prepareForPrint,
  prepareFolderForPrint,
  renderForPrint,
}
