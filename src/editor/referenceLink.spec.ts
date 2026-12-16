import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { EditorSelection, EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'

import { pasteReferenceLink, referenceName } from './referenceLink'

/** `«` and `»` mark the selection. Returns the text after pasting, with `|` at the cursor. */
function paste(marked: string, pasted: string): string | null {
  const from = marked.indexOf('«')
  const to = marked.indexOf('»') - 1
  const doc = marked.replace('«', '').replace('»', '')
  const state = EditorState.create({
    doc,
    selection: EditorSelection.range(from, to),
    extensions: [markdown({ base: markdownLanguage })],
  })
  const spec = pasteReferenceLink(state, pasted)
  if (!spec) return null
  const next = state.update(spec).state
  const head = next.selection.main.head
  const text = next.doc.toString()
  return text.slice(0, head) + '|' + text.slice(head)
}

const URL = 'https://example.com/a'

describe('referenceName', () => {
  it('lowercases, joins words with dashes and drops brackets and colons', () => {
    expect(referenceName(' Malen nach  Zahlen ')).toBe('malen-nach-zahlen')
    expect(referenceName('a: [b]')).toBe('a-b')
    expect(referenceName('[]:')).toBe('link')
  })
})

describe('pasteReferenceLink', () => {
  it('links the selection and adds the definition after the paragraph', () => {
    expect(paste('Ein «Buch» hier.\nNoch.\n\nWeiter.', ` ${URL}\n`)).toBe(
      `Ein [Buch][buch]| hier.\nNoch.\n\n[buch]: ${URL}\n\nWeiter.`,
    )
  })

  it('adds the definition below those after the table', () => {
    const doc = '| a |\n|---|\n| «Buch» |\n\n[x]: https://x.org\n[y]: https://y.org\n\nText'
    expect(paste(doc, URL)).toBe(
      `| a |\n|---|\n| [Buch][buch]| |\n\n[x]: https://x.org\n[y]: https://y.org\n[buch]: ${URL}\n\nText`,
    )
  })

  it('uses a name with the same URL again and numbers one with another', () => {
    expect(paste(`«Buch»\n\n[Buch]: ${URL}`, URL)).toBe(`[Buch][buch]|\n\n[Buch]: ${URL}`)
    expect(paste('«Buch»\n\n[buch]: https://other.org', URL)).toBe(
      `[Buch][buch-2]|\n\n[buch]: https://other.org\n[buch-2]: ${URL}`,
    )
  })

  it('ignores definitions in fenced code', () => {
    expect(paste('«Buch»\n\n```\n[buch]: https://other.org\n```', URL)).toBe(
      `[Buch][buch]|\n\n[buch]: ${URL}\n\n\`\`\`\n[buch]: https://other.org\n\`\`\``,
    )
  })

  it('keeps a definition in its quote or admonition', () => {
    expect(paste('> Ein «Buch»\n> mehr\n>\n> Weiter', URL)).toBe(
      `> Ein [Buch][buch]|\n> mehr\n>\n> [buch]: ${URL}\n>\n> Weiter`,
    )
    expect(paste('!!! note\n    Ein «Buch»\n\nDanach', URL)).toBe(
      `!!! note\n    Ein [Buch][buch]|\n\n    [buch]: ${URL}\n\nDanach`,
    )
    expect(paste('!!! note\n    Ein «Buch»\n\n    [x]: https://x.org', URL)).toBe(
      `!!! note\n    Ein [Buch][buch]|\n\n    [x]: https://x.org\n    [buch]: ${URL}`,
    )
  })

  it('pastes plain over links, after attribute or link starts, in front matter and definitions', () => {
    expect(paste('«[Buch][buch]»', URL)).toBeNull()
    expect(paste('<a href="«x»">', URL)).toBeNull()
    expect(paste("<a href='«x»'>", URL)).toBeNull()
    expect(paste('<a href=«x»>', URL)).toBeNull()
    expect(paste('[a](«x»)', URL)).toBeNull()
    expect(paste('<«x»>', URL)).toBeNull()
    expect(paste('---\ntitle: «Buch»\n---\n\nText', URL)).toBeNull()
    expect(paste('[buch]: «https»://a.org', URL)).toBeNull()
  })

  it('pastes plain in code', () => {
    expect(paste('```\n«Buch»\n```', URL)).toBeNull()
    expect(paste('Ein `«Buch»` hier', URL)).toBeNull()
    expect(paste('> ```\n> «Buch»\n> ```', URL)).toBeNull()
  })

  it('does nothing without a selection, for other text, or over several lines', () => {
    const state = EditorState.create({ doc: 'Buch' })
    expect(pasteReferenceLink(state, URL)).toBeNull()
    expect(paste('«Buch»', 'not a url')).toBeNull()
    expect(paste('«Buch»', 'https://a.org b')).toBeNull()
    expect(paste('«a\nb»', URL)).toBeNull()
    expect(paste('«https://x.org»', URL)).toBeNull()
  })
})
