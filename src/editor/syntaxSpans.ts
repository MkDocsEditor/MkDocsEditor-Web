import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { languages } from '@codemirror/language-data'
import { highlightTree } from '@lezer/highlight'

import { codeHighlightStyle, markdownHighlight, markdownMarkTags } from './codeTheme'

/**
 * The syntax highlighting of the editor for text outside of it (the excerpts of the search):
 * a page is parsed whole, as the editor does, so that a piece of a line gets the colours it has
 * there (front matter, code blocks, links that started before the piece).
 */

/** A piece of a page with the classes of the editor's highlight style. */
export interface SyntaxSpan {
  from: number
  to: number
  classes: string
}

/** Longer pages are left plain: parsing them would take too long for a search as you type. */
export const MAX_HIGHLIGHT_LENGTH = 100_000

const parser = markdown({
  base: markdownLanguage,
  codeLanguages: languages,
  extensions: [markdownMarkTags, markdownHighlight],
}).language.parser

let styleMounted = false

/** The editor mounts the CSS of its highlight style; without an editor on screen, do it here. */
function mountStyle(): void {
  if (styleMounted || typeof document === 'undefined') return
  styleMounted = true
  const rules = codeHighlightStyle.module?.getRules()
  if (!rules) return
  const style = document.createElement('style')
  style.dataset.syntaxSpans = ''
  style.textContent = rules
  document.head.append(style)
}

/** The highlighted pieces of `text`, in order and without overlaps; null for too long a text. */
export function syntaxSpans(text: string): SyntaxSpan[] | null {
  if (text.length > MAX_HIGHLIGHT_LENGTH) return null
  mountStyle()
  const spans: SyntaxSpan[] = []
  highlightTree(parser.parse(text), codeHighlightStyle, (from, to, classes) => {
    spans.push({ from, to, classes })
  })
  return spans
}
