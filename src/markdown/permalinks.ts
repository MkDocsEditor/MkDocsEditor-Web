import type { MarkdownIt, StateCore, Token } from 'markdown-it'

import { slugify } from './headings'

/** Text of a heading's inline tokens, as the `toc` extension makes its slug from. */
function headingText(inline: Token | undefined): string {
  return (inline?.children ?? [])
    .filter((t) => t.type === 'text' || t.type === 'code_inline')
    .map((t) => t.content)
    .join('')
}

/**
 * The `toc` extension with `permalink`: every heading gets its anchor (`{#id}` or the slug of
 * its text, `_1`, `_2` … for repeated ones) and a `¶` link to it.
 */
export function permalinksPlugin(md: MarkdownIt): void {
  md.core.ruler.push('heading_ids', (state: StateCore) => {
    const used = new Map<string, number>()
    const tokens = state.tokens
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!
      if (token.type !== 'heading_open' || token.attrGet('id')) continue
      const base = slugify(headingText(tokens[i + 1])) || 'section'
      const count = used.get(base) ?? 0
      used.set(base, count + 1)
      token.attrSet('id', count === 0 ? base : `${base}_${count}`)
    }
  })

  const original = md.renderer.rules.heading_close
  md.renderer.rules.heading_close = (tokens, idx, options, env, self) => {
    const close = original
      ? original(tokens, idx, options, env, self)
      : self.renderToken(tokens, idx, options)
    const open = tokens
      .slice(0, idx)
      .reverse()
      .find((t) => t.type === 'heading_open')
    const id = open?.attrGet('id')
    if (!id) return close
    const href = md.utils.escapeHtml(`#${id}`)
    return `<a class="headerlink" href="${href}" title="Permanent link">¶</a>${close}`
  }
}
