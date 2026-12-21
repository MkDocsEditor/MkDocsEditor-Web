/**
 * Entry point of the standalone renderer (`npm run build:preview`), which the Android app ships
 * as an asset for its offline preview. It only sets this global and touches nothing else.
 *
 * `window.MkDocsRenderer`:
 * - `renderMarkdown(source)`: sanitized HTML of a page, `renderPage(source)` also its meta data,
 *   `parseFrontMatter(source)` the front matter alone.
 * - `prepareForPrint(root, options)`: gets the rendered page in `root` (the element with the
 *   class `markdown-preview`) ready for printing and resolves with `{ missingImages }` when it
 *   may be printed. See `print.ts` for the options and `docs/pdf.md` of the backend.
 *
 * The stylesheet holds `preview.css` and `print.css` (`@media print`, with its fonts inlined).
 */
import './preview.css'
import './print.css'
import { parseFrontMatter } from './frontMatter'
import { prepareForPrint } from './print'
import { renderMarkdown, renderPage } from './render'

declare global {
  interface Window {
    MkDocsRenderer: {
      renderMarkdown: typeof renderMarkdown
      renderPage: typeof renderPage
      parseFrontMatter: typeof parseFrontMatter
      prepareForPrint: typeof prepareForPrint
    }
  }
}

window.MkDocsRenderer = { renderMarkdown, renderPage, parseFrontMatter, prepareForPrint }
