import type { MarkdownIt, StateCore, StateInline, Token } from 'markdown-it'

/**
 * The inline parts of pymdownx extensions the wiki enables that markdown-it lacks: critic marks
 * (`pymdownx.critic`), subscript (`pymdownx.tilde`) and smart symbols (`pymdownx.smartsymbols`).
 */

/** Critic marks: opening marker, closing marker, and the element they render as. */
const CRITIC = {
  '++': { close: '++}', tag: 'ins' },
  '--': { close: '--}', tag: 'del' },
  '==': { close: '==}', tag: 'mark' },
  '~~': { close: '~~}', tag: 'del' },
  '>>': { close: '<<}', tag: 'span' },
} as const

/** Parses `src[from, to)` as inline Markdown into the current token stream. */
function tokenizeRange(state: StateInline, from: number, to: number): void {
  const oldMax = state.posMax
  state.pos = from
  state.posMax = to
  state.md.inline.tokenize(state)
  state.posMax = oldMax
}

function pushCritic(state: StateInline, tag: string, kind: string, from: number, to: number): void {
  const open = state.push(`critic_${kind}_open`, tag, 1)
  open.attrSet('class', kind === 'comment' ? 'critic comment' : 'critic')
  tokenizeRange(state, from, to)
  state.push(`critic_${kind}_close`, tag, -1)
}

/** `{++added++}`, `{--deleted--}`, `{~~old~>new~~}`, `{==highlighted==}`, `{>>comment<<}`. */
function critic(state: StateInline, silent: boolean): boolean {
  const start = state.pos
  if (state.src.charCodeAt(start) !== 0x7b /* { */) return false
  const marker = state.src.slice(start + 1, start + 3) as keyof typeof CRITIC
  const spec = CRITIC[marker]
  if (!spec) return false
  const contentStart = start + 3
  const end = state.src.indexOf(spec.close, contentStart)
  if (end < 0 || end > state.posMax - 3) return false
  if (silent) return true

  if (marker === '~~') {
    const arrow = state.src.indexOf('~>', contentStart)
    if (arrow < 0 || arrow > end) {
      pushCritic(state, 'del', 'delete', contentStart, end)
    } else {
      pushCritic(state, 'del', 'delete', contentStart, arrow)
      pushCritic(state, 'ins', 'insert', arrow + 2, end)
    }
  } else {
    const kind = { '++': 'insert', '--': 'delete', '==': 'highlight', '>>': 'comment' }[marker]
    pushCritic(state, spec.tag, kind, contentStart, end)
  }
  state.pos = end + 3
  return true
}

/** `H~2~O`: a single tilde on each side, no unescaped white space in between. */
function subscript(state: StateInline, silent: boolean): boolean {
  const start = state.pos
  const max = state.posMax
  if (state.src.charCodeAt(start) !== 0x7e /* ~ */) return false
  if (state.src.charCodeAt(start + 1) === 0x7e) return false
  if (silent) return false
  let pos = start + 1
  let found = false
  while (pos < max) {
    const code = state.src.charCodeAt(pos)
    if (code === 0x7e) {
      found = true
      break
    }
    if (code === 0x5c /* \ */) pos++
    pos++
  }
  if (!found || pos === start + 1) return false
  const content = state.src.slice(start + 1, pos)
  if (/(^|[^\\])\s/.test(content)) return false

  state.push('sub_open', 'sub', 1).markup = '~'
  state.push('text', '', 0).content = content.replace(
    /\\([ \\!"#$%&'()*+,./:;<=>?@[\]^_`{|}~-])/g,
    '$1',
  )
  state.push('sub_close', 'sub', -1).markup = '~'
  state.pos = pos + 1
  return true
}

const SYMBOLS: [RegExp, string][] = [
  [/\(tm\)/gi, '™'],
  [/\(c\)/gi, '©'],
  [/\(r\)/gi, '®'],
  [/(?<!\w)c\/o(?!\w)/g, '℅'],
  [/\+\/-/g, '±'],
  [/=\/=/g, '≠'],
]
/** Arrows, the double one first; plain strings, they are no HTML to filter. */
const ARROWS: [string, string][] = [
  ['<-->', '↔'],
  ['-->', '→'],
  ['<--', '←'],
]

const FRACTIONS: Record<string, string> = {
  '1/4': '¼',
  '1/2': '½',
  '3/4': '¾',
  '1/3': '⅓',
  '2/3': '⅔',
  '1/5': '⅕',
  '2/5': '⅖',
  '3/5': '⅗',
  '4/5': '⅘',
  '1/6': '⅙',
  '5/6': '⅚',
  '1/8': '⅛',
  '3/8': '⅜',
  '5/8': '⅝',
  '7/8': '⅞',
}
const FRACTION = /(?<![\w/])([1-7]\/[2-8])(?![\w/])/g
const ORDINAL = /(?<!\w)(\d+)(st|nd|rd|th)(?!\w)/g

function ordinalSuffix(number: string): string {
  const n = Number(number) % 100
  if (n >= 11 && n <= 13) return 'th'
  return ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'
}

function replaceSymbols(text: string): string {
  let result = text
  for (const [pattern, symbol] of SYMBOLS) result = result.replace(pattern, symbol)
  for (const [arrow, symbol] of ARROWS) result = result.replaceAll(arrow, symbol)
  return result.replace(FRACTION, (match, fraction: string) => FRACTIONS[fraction] ?? match)
}

/** A text token split so that ordinal suffixes (`1st`) become superscript. */
function withOrdinals(token: Token, state: StateCore): Token[] {
  const text = token.content
  const tokens: Token[] = []
  let last = 0
  for (const match of text.matchAll(ORDINAL)) {
    const [, number, suffix] = match
    if (suffix !== ordinalSuffix(number!)) continue
    const at = match.index + number!.length
    const before = new state.Token('text', '', 0)
    before.content = text.slice(last, at)
    const sup = new state.Token('text', '', 0)
    sup.content = suffix
    tokens.push(before, new state.Token('sup_open', 'sup', 1), sup)
    tokens.push(new state.Token('sup_close', 'sup', -1))
    last = at + suffix.length
  }
  if (tokens.length === 0) return [token]
  const rest = new state.Token('text', '', 0)
  rest.content = text.slice(last)
  tokens.push(rest)
  return tokens
}

/** Arrows, ©, ™, fractions and ordinals in text, but not in code or the text of web addresses. */
function smartSymbols(state: StateCore): void {
  for (const block of state.tokens) {
    if (block.type !== 'inline' || !block.children) continue
    const children: Token[] = []
    let inAutolink = false
    for (const token of block.children) {
      if (token.type === 'link_open' && token.markup.includes('auto')) inAutolink = true
      if (token.type === 'link_open' && token.markup === 'linkify') inAutolink = true
      if (token.type === 'link_close') inAutolink = false
      if (token.type !== 'text' || inAutolink) {
        children.push(token)
        continue
      }
      token.content = replaceSymbols(token.content)
      children.push(...withOrdinals(token, state))
    }
    block.children = children
  }
}

export function pymdownxPlugin(md: MarkdownIt): void {
  md.inline.ruler.after('text', 'critic', critic)
  md.inline.ruler.after('emphasis', 'subscript', subscript)
  // last, after web addresses became links and `{: attributes}` were read
  md.core.ruler.push('smartsymbols', smartSymbols)
}
