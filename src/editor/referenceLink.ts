import { syntaxTree } from '@codemirror/language'
import { EditorSelection } from '@codemirror/state'
import type { EditorState, Text, TransactionSpec } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

/**
 * Pasting a URL over selected text makes a reference-style link: `[Buch][buch]` in place of the
 * text, and `[buch]: https://…` below its block (a table or paragraph), so tables stay narrow.
 * The same rules hold in the Android client:
 *
 * - only with one selection of one line that is no URL itself and not in code (fenced or
 *   inline), and a pasted text that is one http(s) URL (trimmed, without spaces);
 * - the name is the selected text, trimmed and lowercased, with runs of white space as `-`, and
 *   without `[`, `]`, `:` and control characters; `link` when nothing is left;
 * - a name defined on the page (no matter the case) with the same URL is used again; one with
 *   another URL gets `-2`, `-3`, … until the name is free or has the same URL;
 * - a new definition goes after the block of the selection (up to the next blank line, outside
 *   fenced code): below the definitions that follow the block after a blank line, or else after
 *   a blank line of its own;
 * - the cursor goes right after the link.
 */

const URL = /^https?:\/\/\S+$/i
const DEFINITION = /^ {0,3}\[([^\]]+)\]:[ \t]*<?([^\s>]+)>?/
const FENCE = /^ {0,3}(`{3,}|~{3,})/

/** The name of a link made from its text. */
export function referenceName(text: string): string {
  const name = text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[[\]:\u0000-\u001f\u007f]/g, '')
  return name || 'link'
}

/** Which lines (1-based) are inside fenced code, fences included. */
function fencedLines(doc: Text): Set<number> {
  const fenced = new Set<number>()
  let open: string | null = null
  for (let n = 1; n <= doc.lines; n++) {
    const marker = FENCE.exec(doc.line(n).text)?.[1]
    if (open) {
      fenced.add(n)
      if (marker && marker[0] === open[0] && marker.length >= open.length) open = null
    } else if (marker) {
      fenced.add(n)
      open = marker
    }
  }
  return fenced
}

/** The URLs of the link definitions of the page, by lowercased name (the first one counts). */
function definitions(doc: Text, fenced: Set<number>): Map<string, string> {
  const found = new Map<string, string>()
  for (let n = 1; n <= doc.lines; n++) {
    if (fenced.has(n)) continue
    const match = DEFINITION.exec(doc.line(n).text)
    const name = match?.[1]!.toLowerCase()
    if (match && name && !found.has(name)) found.set(name, match[2]!)
  }
  return found
}

/** Where a new definition goes, and the text to insert there. */
function definitionPlace(
  doc: Text,
  fenced: Set<number>,
  line: number,
  definition: string,
): { at: number; insert: string } {
  const blank = (n: number) => !fenced.has(n) && doc.line(n).text.trim() === ''
  let end = line
  while (end < doc.lines && !blank(end + 1)) end++
  let next = end + 1
  while (next <= doc.lines && blank(next)) next++
  const isDefinition = (n: number) => !fenced.has(n) && DEFINITION.test(doc.line(n).text)
  if (next <= doc.lines && next > end + 1 && isDefinition(next)) {
    while (next < doc.lines && isDefinition(next + 1)) next++
    return { at: doc.line(next).to, insert: '\n' + definition }
  }
  return { at: doc.line(end).to, insert: '\n\n' + definition }
}

const CODE = new Set(['InlineCode', 'FencedCode', 'CodeBlock'])

/** Whether a place is in code, as far as the markdown parser of the editor knows. */
function inCode(state: EditorState, pos: number): boolean {
  for (
    let node: ReturnType<ReturnType<typeof syntaxTree>['resolveInner']> | null = syntaxTree(
      state,
    ).resolveInner(pos, 1);
    node;
    node = node.parent
  ) {
    if (CODE.has(node.name)) return true
  }
  return false
}

/** The transaction that pastes `pasted` as a reference link, or null when it does not apply. */
export function pasteReferenceLink(state: EditorState, pasted: string): TransactionSpec | null {
  const url = pasted.trim()
  const range = state.selection.main
  if (state.selection.ranges.length !== 1 || range.empty || !URL.test(url)) return null
  const text = state.sliceDoc(range.from, range.to)
  if (text.includes('\n') || URL.test(text.trim())) return null

  const doc = state.doc
  const fenced = fencedLines(doc)
  if (fenced.has(doc.lineAt(range.from).number) || inCode(state, range.from)) return null
  const defined = definitions(doc, fenced)
  const base = referenceName(text)
  let name = base
  for (let n = 2; defined.has(name) && defined.get(name) !== url; n++) name = `${base}-${n}`

  const link = `[${text}][${name}]`
  const changes = [{ from: range.from, to: range.to, insert: link }]
  if (!defined.has(name)) {
    const place = definitionPlace(doc, fenced, doc.lineAt(range.from).number, `[${name}]: ${url}`)
    changes.push({ from: place.at, to: place.at, insert: place.insert })
  }
  return {
    changes,
    selection: EditorSelection.cursor(range.from + link.length),
    scrollIntoView: true,
    userEvent: 'input.paste',
  }
}

/** Turns a URL pasted over selected text into a reference link. */
export const referenceLinkPaste = EditorView.domEventHandlers({
  paste(event, view) {
    const data = event.clipboardData
    if (!data || view.state.readOnly || data.files.length > 0) return false
    const spec = pasteReferenceLink(view.state, data.getData('text/plain'))
    if (!spec) return false
    event.preventDefault()
    view.dispatch(spec)
    return true
  },
})
