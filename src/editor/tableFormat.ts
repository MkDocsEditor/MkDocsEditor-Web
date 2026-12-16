import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import { MapMode } from '@codemirror/state'
import type {
  ChangeSpec,
  EditorState,
  Extension,
  Transaction,
  TransactionSpec,
} from '@codemirror/state'
import { ViewPlugin } from '@codemirror/view'
import type { EditorView, ViewUpdate } from '@codemirror/view'

import { remoteChange } from './appearance'
import { remoteSelections } from './remoteCursors'

/**
 * Lines up the pipes of markdown tables, for people who edit them as text. The same rules hold
 * in the Android client:
 *
 * - every cell is padded with spaces to the width of its column: `| text  |`, at least 3 wide;
 *   the text goes right for `---:` and to the middle for `:---:` (an odd space to the right);
 * - the delimiter row gets dashes for the full width of the column and its padding
 *   (`|-------|`), keeping alignment colons (`|:------|`, `|:-----:|`, `|------:|`);
 * - widths are display widths (`displayWidth`): emoji such as ✅ and CJK are 2 columns;
 * - escaped pipes (`\|`) and pipes inside inline code do not separate cells;
 * - every row starts and ends with a pipe; rows with fewer cells get empty ones;
 * - a table with a body row of more cells than the header row stays as it is (the extra cells
 *   are not shown, and lining them up would change the table);
 * - a table ends at the first line after its delimiter row without a separating pipe;
 * - tables in fenced code are not tables (the markdown parser knows them), in quotes too;
 * - a table with someone else's cursor or selection in it stays as it is (checked again right
 *   before the edit), so that two clients do not both pad it.
 *
 * The editor formats a table when the cursor leaves it, so the cursor never jumps while typing.
 */

/** Code points of East Asian Width W and F, as [first, last] pairs (Unicode 18). */
// prettier-ignore
const WIDE = [
  0x1100,0x115f,0x231a,0x231b,0x2329,0x232a,0x23e9,0x23ec,0x23f0,0x23f0,0x23f3,0x23f3,0x25fd,0x25fe,
  0x2614,0x2615,0x2630,0x2637,0x2648,0x2653,0x267f,0x267f,0x268a,0x268f,0x2693,0x2693,0x26a1,0x26a1,
  0x26aa,0x26ab,0x26bd,0x26be,0x26c4,0x26c5,0x26ce,0x26ce,0x26d4,0x26d4,0x26ea,0x26ea,0x26f2,0x26f3,
  0x26f5,0x26f5,0x26fa,0x26fa,0x26fd,0x26fd,0x2705,0x2705,0x270a,0x270b,0x2728,0x2728,0x274c,0x274c,
  0x274e,0x274e,0x2753,0x2755,0x2757,0x2757,0x2795,0x2797,0x27b0,0x27b0,0x27bf,0x27bf,0x2b1b,0x2b1c,
  0x2b50,0x2b50,0x2b55,0x2b55,0x2e80,0x2e99,0x2e9b,0x2ef3,0x2f00,0x2fd5,0x2ff0,0x303e,0x3041,0x3096,
  0x3099,0x30ff,0x3105,0x312f,0x3131,0x318e,0x3190,0x31e5,0x31ef,0x321e,0x3220,0x3247,0x3250,0xa48c,
  0xa490,0xa4c6,0xa960,0xa97c,0xac00,0xd7a3,0xf900,0xfaff,0xfe10,0xfe19,0xfe30,0xfe52,0xfe54,0xfe66,
  0xfe68,0xfe6b,0xff01,0xff60,0xffe0,0xffe6,0x16fe0,0x16fe4,0x16ff0,0x16ff6,0x17000,0x18cda,
  0x18cff,0x18d20,0x18d80,0x18df2,0x18e00,0x19191,0x191a0,0x191d2,0x1aff0,0x1aff3,0x1aff5,0x1affb,
  0x1affd,0x1affe,0x1b000,0x1b128,0x1b132,0x1b132,0x1b150,0x1b152,0x1b155,0x1b155,0x1b164,0x1b168,
  0x1b170,0x1b2fb,0x1d300,0x1d356,0x1d360,0x1d376,0x1f004,0x1f004,0x1f0cf,0x1f0cf,0x1f18e,0x1f18e,
  0x1f191,0x1f19a,0x1f1ae,0x1f1ae,0x1f200,0x1f202,0x1f210,0x1f23b,0x1f240,0x1f248,0x1f250,0x1f251,
  0x1f260,0x1f265,0x1f300,0x1f320,0x1f32d,0x1f335,0x1f337,0x1f37c,0x1f37e,0x1f393,0x1f3a0,0x1f3ca,
  0x1f3cf,0x1f3d3,0x1f3e0,0x1f3f0,0x1f3f4,0x1f3f4,0x1f3f8,0x1f43e,0x1f440,0x1f440,0x1f442,0x1f4fc,
  0x1f4ff,0x1f53d,0x1f54b,0x1f54e,0x1f550,0x1f567,0x1f57a,0x1f57a,0x1f595,0x1f596,0x1f5a4,0x1f5a4,
  0x1f5fb,0x1f64f,0x1f680,0x1f6c5,0x1f6cc,0x1f6cc,0x1f6d0,0x1f6d2,0x1f6d5,0x1f6d9,0x1f6dc,0x1f6df,
  0x1f6eb,0x1f6ec,0x1f6f4,0x1f6fc,0x1f7da,0x1f7da,0x1f7e0,0x1f7eb,0x1f7f0,0x1f7f0,0x1f90c,0x1f93a,
  0x1f93c,0x1f945,0x1f947,0x1f9ff,0x1fa70,0x1fa7c,0x1fa80,0x1fac6,0x1fac8,0x1fac8,0x1facc,0x1fadd,
  0x1fadf,0x1faeb,0x1faef,0x1fafa,0x20000,0x2fffd,0x30000,0x3fffd,
]

function isWide(code: number): boolean {
  let low = 0
  let high = WIDE.length / 2 - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (code < WIDE[2 * middle]!) high = middle - 1
    else if (code > WIDE[2 * middle + 1]!) low = middle + 1
    else return true
  }
  return false
}

const EMOJI_PRESENTATION = 0xfe0f
const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}]$/u

/**
 * How many columns a text takes in a monospace editor, counted per code point: 0 for combining
 * marks and format characters (general category Mn, Me, Cf), 2 for East Asian Width W or F,
 * else 1. The emoji variation selector (U+FE0F) makes a narrow character before it wide (❤️).
 */
export function displayWidth(text: string): number {
  let width = 0
  let previous = 0
  for (const char of text) {
    const code = char.codePointAt(0)!
    const own =
      code === EMOJI_PRESENTATION
        ? previous === 1
          ? 1
          : 0
        : ZERO_WIDTH.test(char)
          ? 0
          : isWide(code)
            ? 2
            : 1
    width += own
    previous = code === EMOJI_PRESENTATION ? 0 : own
  }
  return width
}

/**
 * The cells of a table row, trimmed. A backslash escapes the next character, and a pipe inside
 * inline code (a run of backticks up to the next run of the same length) separates nothing.
 */
export function splitRow(row: string): string[] {
  return split(row).cells
}

/** Whether a line has a pipe that separates cells (a table ends before a line without one). */
export function hasSeparator(row: string): boolean {
  return split(row).separators > 0
}

function split(row: string): { cells: string[]; separators: number } {
  const text = row.trim()
  const cells: string[] = []
  let start = 0
  let separators = 0
  let i = 0
  while (i < text.length) {
    const char = text[i]
    if (char === '\\') {
      i += 2
    } else if (char === '`') {
      let run = 1
      while (text[i + run] === '`') run++
      const fence = '`'.repeat(run)
      let close = text.indexOf(fence, i + run)
      // a longer run of backticks does not close the code
      while (close >= 0 && text[close + run] === '`') {
        let end = close
        while (text[end] === '`') end++
        close = text.indexOf(fence, end)
      }
      i = close >= 0 ? close + run : i + run
    } else if (char === '|') {
      cells.push(text.slice(start, i))
      separators++
      start = ++i
    } else {
      i++
    }
  }
  cells.push(text.slice(start))
  if (text.startsWith('|')) cells.shift()
  // a closing pipe leaves an empty last part (an escaped one does not split)
  if (cells.length > 1 && text.endsWith('|') && cells[cells.length - 1] === '') cells.pop()
  return { cells: cells.map((cell) => cell.trim()), separators }
}

type Align = 'none' | 'left' | 'center' | 'right'

const DELIMITER_CELL = /^:?-+:?$/
const MIN_WIDTH = 3

function alignOf(cell: string): Align {
  const left = cell.startsWith(':')
  const right = cell.endsWith(':')
  return left && right ? 'center' : left ? 'left' : right ? 'right' : 'none'
}

function delimiterCell(align: Align, width: number): string {
  // the dashes also cover the space on both sides of the text
  const total = width + 2
  switch (align) {
    case 'left':
      return ':' + '-'.repeat(total - 1)
    case 'right':
      return '-'.repeat(total - 1) + ':'
    case 'center':
      return ':' + '-'.repeat(total - 2) + ':'
    default:
      return '-'.repeat(total)
  }
}

/**
 * The rows of a table (header, delimiter, body), formatted. Null when they are no table or the
 * table has to stay as it is (see above).
 */
export function formatTableRows(rows: readonly string[]): string[] | null {
  if (rows.length < 2) return null
  const cells = rows.map(splitRow)
  const columns = cells[0]!.length
  const delimiter = cells[1]!
  if (delimiter.length !== columns || !delimiter.every((cell) => DELIMITER_CELL.test(cell)))
    return null
  if (cells.some((row) => row.length > columns)) return null
  const aligns = delimiter.map(alignOf)
  const body = cells.filter((_, index) => index !== 1)
  for (const row of body) while (row.length < columns) row.push('')
  const widths = aligns.map((_, column) =>
    Math.max(MIN_WIDTH, ...body.map((row) => displayWidth(row[column]!))),
  )
  const pad = (cell: string, column: number) => {
    const space = widths[column]! - displayWidth(cell)
    const before =
      aligns[column] === 'right' ? space : aligns[column] === 'center' ? Math.floor(space / 2) : 0
    return ' '.repeat(before) + cell + ' '.repeat(space - before)
  }
  const line = (row: string[]) => '| ' + row.map(pad).join(' | ') + ' |'
  return [
    line(body[0]!),
    '|' + aligns.map((align, column) => delimiterCell(align, widths[column]!)).join('|') + '|',
    ...body.slice(1).map(line),
  ]
}

/** A table of the document: from the start of its first line to the end of its last one. */
export interface TableRange {
  from: number
  to: number
}

/** The table around a place of the document, if there is one. */
export function tableAt(state: EditorState, pos: number): TableRange | null {
  const tree = ensureSyntaxTree(state, pos, 50) ?? syntaxTree(state)
  for (const side of [1, -1] as const) {
    for (
      let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(pos, side);
      node;
      node = node.parent
    ) {
      if (node.name !== 'Table') continue
      // the parser also takes lines without pipes as rows (as GFM does), Android does not
      const doc = state.doc
      const first = doc.lineAt(node.from).number
      const parsedLast = doc.lineAt(node.to).number
      let last = Math.min(first + 1, parsedLast)
      while (last < parsedLast && hasSeparator(doc.line(last + 1).text)) last++
      const range = { from: doc.line(first).from, to: doc.line(last).to }
      return pos <= range.to ? range : null
    }
  }
  return null
}

/** What starts a table line inside a quote or list: spaces and `>`. */
const LINE_PREFIX = /^[ \t>]*/

/**
 * Whether the cursor or selection of someone else is in a table. They format it when they leave
 * it, and two clients formatting it at the same time would both pad it (the edits merge).
 */
function othersInside(state: EditorState, table: TableRange): boolean {
  const others = state.field(remoteSelections, false) ?? []
  return others.some((other) => other.from <= table.to && other.to >= table.from)
}

/** The changes that format the table at `pos`; none when there is nothing to change. */
export function formatTableChanges(state: EditorState, pos: number): ChangeSpec[] {
  const table = tableAt(state, pos)
  if (!table || othersInside(state, table)) return []
  const doc = state.doc
  const first = doc.lineAt(table.from).number
  const last = doc.lineAt(table.to).number
  const lines = []
  for (let n = first; n <= last; n++) lines.push(doc.line(n))
  const prefix = LINE_PREFIX.exec(lines[0]!.text)![0]
  if (!lines.every((line) => line.text.startsWith(prefix))) return []
  const formatted = formatTableRows(lines.map((line) => line.text.slice(prefix.length)))
  if (!formatted) return []
  const changes: ChangeSpec[] = []
  lines.forEach((line, index) => {
    const old = line.text
    const next = prefix + formatted[index]
    if (old === next) return
    // only the part that differs, so that what others type at the same time survives
    let start = 0
    while (start < old.length && start < next.length && old[start] === next[start]) start++
    let end = 0
    while (
      end < old.length - start &&
      end < next.length - start &&
      old[old.length - 1 - end] === next[next.length - 1 - end]
    )
      end++
    changes.push({
      from: line.from + start,
      to: line.from + old.length - end,
      insert: next.slice(start, next.length - end),
    })
  })
  return changes
}

const USER_EVENT = 'input.format.table'

/** A move or edit of this user (not of others, not undo or redo, not this formatting). */
function movedByUser(tr: Transaction): boolean {
  if (tr.annotation(remoteChange)) return false
  if (tr.isUserEvent('undo') || tr.isUserEvent('redo') || tr.isUserEvent(USER_EVENT)) return false
  return tr.selection !== undefined || tr.docChanged
}

/** Formats a table when this user's cursor leaves it. */
export function tableAutoFormat(): Extension {
  return ViewPlugin.fromClass(
    class {
      /** The table the cursor is in. */
      table: TableRange | null

      constructor(view: EditorView) {
        this.table = tableAt(view.state, view.state.selection.main.head)
      }

      update(update: ViewUpdate) {
        const left = this.table
        const state = update.state
        const head = state.selection.main.head
        this.table = tableAt(state, head)
        if (!left || state.readOnly || !update.transactions.some(movedByUser)) return
        // null when the table's first line is gone: no table to format then
        const start = update.changes.mapPos(left.from, 1, MapMode.TrackDel)
        if (start === null) return
        const now = tableAt(state, start)
        if (!now || (this.table && this.table.from === now.from)) return
        // CodeMirror refuses dispatches during an update
        queueMicrotask(() => {
          const view = update.view
          if (view.state !== state) return
          const changes = formatTableChanges(state, start)
          if (changes.length > 0) view.dispatch({ changes, userEvent: USER_EVENT })
        })
      }
    },
  )
}

/** The changes that format every table of the document. */
export function formatAllTablesChanges(state: EditorState): ChangeSpec[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state)
  const changes: ChangeSpec[] = []
  tree.iterate({
    enter: (node) => {
      if (node.name !== 'Table') return
      changes.push(...formatTableChanges(state, node.from))
      return false
    },
  })
  return changes
}

/** The "Format tables" command: lines up every table of the page. */
export function formatAllTables(state: EditorState): TransactionSpec | null {
  const changes = formatAllTablesChanges(state)
  return changes.length > 0 ? { changes, userEvent: USER_EVENT } : null
}
