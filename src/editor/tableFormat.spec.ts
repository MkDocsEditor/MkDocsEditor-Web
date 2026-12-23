import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { EditorSelection, EditorState } from '@codemirror/state'
import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it } from 'vitest'

import {
  displayWidth,
  formatAllTables,
  formatTableRows,
  splitRow,
  tableAutoFormat,
} from './tableFormat'
import { remoteCursors } from './remoteCursors'
import { setPeers } from './remotePeers'

const lang = markdown({ base: markdownLanguage })

function apply(doc: string): string {
  const state = EditorState.create({ doc, extensions: [lang] })
  const spec = formatAllTables(state)
  return spec ? state.update(spec).state.doc.toString() : doc
}

describe('displayWidth', () => {
  it('counts emoji and CJK as 2, combining marks and joiners as 0', () => {
    expect(displayWidth('abc')).toBe(3)
    expect(displayWidth('✅')).toBe(2)
    expect(displayWidth('日本')).toBe(4)
    expect(displayWidth('é')).toBe(1)
    expect(displayWidth('❤️')).toBe(2)
    expect(displayWidth('✅️')).toBe(2)
    expect(displayWidth('Körper')).toBe(6)
  })
})

describe('splitRow', () => {
  it('splits at pipes, not escaped ones or ones in code', () => {
    expect(splitRow('| a | b \\| c | `x|y` |')).toEqual(['a', 'b \\| c', '`x|y`'])
    expect(splitRow('a | b')).toEqual(['a', 'b'])
    expect(splitRow('| a |  |')).toEqual(['a', ''])
    expect(splitRow('| `` a ` | b `` | c |')).toEqual(['`` a ` | b ``', 'c'])
    expect(splitRow('| ` | c |')).toEqual(['`', 'c'])
  })
})

describe('formatTableRows', () => {
  it('pads cells and fills the delimiter row with dashes', () => {
    expect(
      formatTableRows([
        '| Person | Geschenk | ✅ |',
        '|---|---|---|',
        '| Karl-Heinz | Buch | ✅ |',
        '| Rita | |',
      ]),
    ).toEqual([
      '| Person     | Geschenk | ✅  |',
      '|------------|----------|-----|',
      '| Karl-Heinz | Buch     | ✅  |',
      '| Rita       |          |     |',
    ])
  })

  it('keeps alignment markers and aligns the text by them', () => {
    expect(formatTableRows(['a|b|c', ':-|:-:|-:', 'x|y|z'])).toEqual([
      '| a   |  b  |   c |',
      '|:----|:---:|----:|',
      '| x   |  y  |   z |',
    ])
  })

  it('leaves tables with more cells in a row than in the header', () => {
    expect(formatTableRows(['| a |', '|---|', '| x | y |'])).toBeNull()
  })

  it('needs a delimiter row', () => {
    expect(formatTableRows(['| a |', '| b |'])).toBeNull()
  })
})

describe('formatAllTables', () => {
  it('formats tables, keeps the prefix of quotes, and skips fenced code', () => {
    const doc = [
      '| a | b |',
      '|-|-|',
      '| long text | x |',
      '',
      '> | q |',
      '> |-|',
      '> | 1 |',
      '',
      '```',
      '| a | b |',
      '|-|-|',
      '```',
    ].join('\n')
    expect(apply(doc)).toBe(
      [
        '| a         | b   |',
        '|-----------|-----|',
        '| long text | x   |',
        '',
        '> | q   |',
        '> |-----|',
        '> | 1   |',
        '',
        '```',
        '| a | b |',
        '|-|-|',
        '```',
      ].join('\n'),
    )
  })

  it('ends a table at the first line without a separating pipe', () => {
    expect(apply('| a |\n|-|\nplain text\n| b |')).toBe('| a   |\n|-----|\nplain text\n| b |')
    expect(apply('| a | b |\n|-|-|\n| x |\n- list')).toBe(
      '| a   | b   |\n|-----|-----|\n| x   |     |\n- list',
    )
  })

  it('leaves tables in fenced code inside a quote', () => {
    const doc = '> ```\n> | a | b |\n> |-|-|\n> ```'
    expect(apply(doc)).toBe(doc)
  })

  it('changes nothing in a formatted table', () => {
    const doc = '| a   |\n|-----|\n| b   |'
    const state = EditorState.create({ doc, extensions: [lang] })
    expect(formatAllTables(state)).toBeNull()
  })
})

describe('tableAutoFormat', () => {
  let view: EditorView | null = null
  afterEach(() => view?.destroy())

  function editor(doc: string, cursor: number, more: Extension = []): EditorView {
    view = new EditorView({
      state: EditorState.create({
        doc,
        selection: EditorSelection.cursor(cursor),
        extensions: [lang, tableAutoFormat(), more],
      }),
      parent: document.body,
    })
    return view
  }

  it('formats a table when the cursor leaves it, not while it is in it', async () => {
    const doc = '| a | b |\n|-|-|\n| x | y |\n\ntext'
    const v = editor(doc, 2)
    v.dispatch({
      changes: { from: 2, insert: 'abc' },
      selection: { anchor: 5 },
      userEvent: 'input',
    })
    await Promise.resolve()
    expect(v.state.doc.toString()).toBe('| abca | b |\n|-|-|\n| x | y |\n\ntext')
    v.dispatch({ selection: { anchor: v.state.doc.length }, userEvent: 'select' })
    await Promise.resolve()
    expect(v.state.doc.toString()).toBe('| abca | b   |\n|------|-----|\n| x    | y   |\n\ntext')
    expect(v.state.selection.main.head).toBe(v.state.doc.length)
  })

  it('leaves the table alone when only others move the text', async () => {
    const doc = '| a | b |\n|-|-|\n\ntext'
    const v = editor(doc, 2)
    v.dispatch({ changes: { from: 0, insert: 'x\n\n' } })
    await Promise.resolve()
    expect(v.state.doc.toString()).toBe('x\n\n| a | b |\n|-|-|\n\ntext')
  })

  it('leaves a table with the cursor of someone else in it', async () => {
    const doc = '| a | b |\n|-|-|\n\ntext'
    const v = editor(doc, 2, remoteCursors())
    const peer = {
      username: 'p',
      displayName: 'P',
      color: '#f00',
      selections: [{ anchor: 4, head: 4 }],
    }
    v.dispatch({ effects: setPeers.of([peer as never]) })
    v.dispatch({ selection: { anchor: v.state.doc.length }, userEvent: 'select' })
    await Promise.resolve()
    expect(v.state.doc.toString()).toBe(doc)
  })

  it('formats nothing when the lines of the table were deleted', async () => {
    // without the table, its old start would be the start of the next table
    const doc = 'x\n| a | b |\n|-|-|\n\n| c | d |\n|-|-|\n\ntext'
    const v = editor(doc, 4)
    v.dispatch({ changes: { from: 0, to: 19 }, selection: { anchor: 19 }, userEvent: 'delete' })
    await Promise.resolve()
    expect(v.state.doc.toString()).toBe(doc.slice(19))
  })
})
