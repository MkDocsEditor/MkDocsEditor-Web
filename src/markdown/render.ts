import DOMPurify from 'dompurify'
import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import cpp from 'highlight.js/lib/languages/cpp'
import csharp from 'highlight.js/lib/languages/csharp'
import css from 'highlight.js/lib/languages/css'
import diff from 'highlight.js/lib/languages/diff'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import go from 'highlight.js/lib/languages/go'
import graphql from 'highlight.js/lib/languages/graphql'
import ini from 'highlight.js/lib/languages/ini'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import kotlin from 'highlight.js/lib/languages/kotlin'
import less from 'highlight.js/lib/languages/less'
import lua from 'highlight.js/lib/languages/lua'
import makefile from 'highlight.js/lib/languages/makefile'
import markdown from 'highlight.js/lib/languages/markdown'
import nginx from 'highlight.js/lib/languages/nginx'
import objectivec from 'highlight.js/lib/languages/objectivec'
import perl from 'highlight.js/lib/languages/perl'
import php from 'highlight.js/lib/languages/php'
import phpTemplate from 'highlight.js/lib/languages/php-template'
import plaintext from 'highlight.js/lib/languages/plaintext'
import powershell from 'highlight.js/lib/languages/powershell'
import python from 'highlight.js/lib/languages/python'
import pythonRepl from 'highlight.js/lib/languages/python-repl'
import r from 'highlight.js/lib/languages/r'
import ruby from 'highlight.js/lib/languages/ruby'
import rust from 'highlight.js/lib/languages/rust'
import scss from 'highlight.js/lib/languages/scss'
import shell from 'highlight.js/lib/languages/shell'
import sql from 'highlight.js/lib/languages/sql'
import swift from 'highlight.js/lib/languages/swift'
import typescript from 'highlight.js/lib/languages/typescript'
import vbnet from 'highlight.js/lib/languages/vbnet'
import wasm from 'highlight.js/lib/languages/wasm'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'
import markdownIt from 'markdown-it'
import type { MarkdownIt } from 'markdown-it'
import attrs from 'markdown-it-attrs'
import deflist from 'markdown-it-deflist'
import footnote from 'markdown-it-footnote'
import mark from 'markdown-it-mark'
import taskLists from 'markdown-it-task-lists'

import { admonitionPlugin } from './admonition'
import { permalinksPlugin } from './permalinks'
import { pymdownxPlugin } from './pymdownx'
import { blankFrontMatter, parseFrontMatter } from './frontMatter'
import type { PageMeta } from './frontMatter'
import { spacedLinksPlugin } from './spacedLinks'

const languages = {
  bash,
  cpp,
  csharp,
  css,
  diff,
  dockerfile,
  go,
  graphql,
  ini,
  java,
  javascript,
  json,
  kotlin,
  less,
  lua,
  makefile,
  markdown,
  nginx,
  objectivec,
  perl,
  php,
  'php-template': phpTemplate,
  plaintext,
  powershell,
  python,
  'python-repl': pythonRepl,
  r,
  ruby,
  rust,
  scss,
  shell,
  sql,
  swift,
  typescript,
  vbnet,
  wasm,
  xml,
  yaml,
}
for (const [name, language] of Object.entries(languages)) hljs.registerLanguage(name, language)
hljs.registerAliases(['sh', 'zsh', 'console'], { languageName: 'bash' })
hljs.registerAliases(['js'], { languageName: 'javascript' })
hljs.registerAliases(['ts'], { languageName: 'typescript' })
hljs.registerAliases(['html', 'vue', 'svg'], { languageName: 'xml' })
hljs.registerAliases(['yml'], { languageName: 'yaml' })
hljs.registerAliases(['toml', 'conf'], { languageName: 'ini' })
hljs.registerAliases(['py'], { languageName: 'python' })
hljs.registerAliases(['md'], { languageName: 'markdown' })
hljs.registerAliases(['kt', 'kts'], { languageName: 'kotlin' })
hljs.registerAliases(['golang'], { languageName: 'go' })
hljs.registerAliases(['c', 'h', 'hpp', 'cc'], { languageName: 'cpp' })
hljs.registerAliases(['docker'], { languageName: 'dockerfile' })
hljs.registerAliases(['patch'], { languageName: 'diff' })
hljs.registerAliases(['rs'], { languageName: 'rust' })
hljs.registerAliases(['ps1', 'pwsh'], { languageName: 'powershell' })
hljs.registerAliases(['text', 'txt'], { languageName: 'plaintext' })

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

/** A fenced code block's info as superfences reads it: `lang attr="…"` or `{.lang attr="…"}`. */
interface FenceInfo {
  lang: string
  title?: string
  /** First line number. */
  start: number
}

function parseFenceInfo(info: string): FenceInfo {
  const trimmed = info.trim()
  const braced = /^\{(.*)\}$/.exec(trimmed)
  const body = braced ? braced[1]! : trimmed
  const lang = braced
    ? (/(?:^|\s)\.([\w#+.-]+)/.exec(body)?.[1] ?? '')
    : (/^[^\s{]*/.exec(body)?.[0] ?? '')
  const attrs = new Map<string, string>()
  for (const match of body.matchAll(/(?<![\w-])([\w-]+)=(?:"([^"]*)"|'([^']*)'|(\S+))/g)) {
    attrs.set(match[1]!, match[2] ?? match[3] ?? match[4] ?? '')
  }
  const start = Number(attrs.get('linenums'))
  return {
    lang,
    ...(attrs.get('title') ? { title: attrs.get('title')! } : {}),
    start: Number.isInteger(start) && start > 0 ? start : 1,
  }
}

/** Highlighted code; plain text without a known language (codehilite with `guess_lang: false`). */
function highlight(code: string, lang: string): string {
  return lang && hljs.getLanguage(lang)
    ? hljs.highlight(code, { language: lang, ignoreIllegals: true }).value
    : escapeHtml(code)
}

/** A code block as codehilite with `linenums` shows it: line numbers, and the title on top. */
function codeBlock(code: string, { lang, title, start }: FenceInfo): string {
  const known = lang && hljs.getLanguage(lang)
  const lines = code.replace(/\n$/, '').split('\n').length
  const numbers = Array.from({ length: lines }, (_, i) => start + i).join('\n')
  const heading = title ? `<span class="filename">${escapeHtml(title)}</span>` : ''
  const codeClass = known ? ` class="language-${escapeHtml(lang)}"` : ''
  return (
    `<div class="highlight">${heading}<pre class="hljs linenums">` +
    `<span class="linenos" aria-hidden="true">${numbers}</span>` +
    `<code${codeClass}>${highlight(code, lang)}</code></pre></div>\n`
  )
}

/** `#!python code` or `:::python code`: highlighted inline code (pymdownx.inlinehilite). */
const INLINE_HILITE = /^(?:#!|:::)([\w#+.-]+) ([\s\S]+)$/

/** Fences with their info read; markdown-it's `meta` of a token is not typed for it. */
const fenceInfo = new WeakMap<object, FenceInfo>()

function createRenderer(): MarkdownIt {
  const md = markdownIt({ html: true, linkify: true, typographer: false })

  // magiclink: web addresses with a scheme, and ones starting with www. or ftp.
  md.linkify.set({ fuzzyLink: true })
  const match = md.linkify.match.bind(md.linkify)
  md.linkify.match = (text: string) =>
    match(text)?.filter((link) => link.schema !== '' || /^(www|ftp)\./i.test(link.raw)) ?? null

  // superfences reads the info of a fence before markdown-it-attrs would take its braces
  md.core.ruler.after('block', 'fence_info', (state) => {
    for (const token of state.tokens) {
      if (token.type !== 'fence') continue
      fenceInfo.set(token, parseFenceInfo(token.info))
      token.info = ''
    }
  })
  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx]!
    return codeBlock(token.content, fenceInfo.get(token) ?? parseFenceInfo(token.info))
  }
  md.renderer.rules.code_block = (tokens, idx) =>
    codeBlock(tokens[idx]!.content, { lang: '', start: 1 })
  md.renderer.rules.code_inline = (tokens, idx) => {
    const content = tokens[idx]!.content
    const hilite = INLINE_HILITE.exec(content)
    if (!hilite) return `<code>${escapeHtml(content)}</code>`
    const [, lang, code] = hilite
    const known = hljs.getLanguage(lang!)
    const codeClass = known ? ` language-${escapeHtml(lang!)}` : ''
    return `<code class="highlight${codeClass}">${highlight(code!, lang!)}</code>`
  }

  md.use(spacedLinksPlugin)
  md.use(admonitionPlugin)
  md.use(permalinksPlugin)
  md.use(pymdownxPlugin)
  md.use(footnote)
  md.use(taskLists, { enabled: false, label: true })
  md.use(deflist)
  md.use(mark)
  md.use(attrs, { allowedAttributes: ['id', 'class', 'width', 'height', 'align'] })

  // Remember the source line of every block, so the preview can follow the editor.
  for (const rule of [
    'paragraph_open',
    'heading_open',
    'list_item_open',
    'table_open',
    'blockquote_open',
    'admonition_open',
  ] as const) {
    const original = md.renderer.rules[rule]
    md.renderer.rules[rule] = (tokens, idx, options, env, self) => {
      const token = tokens[idx]!
      if (token.map) token.attrSet('data-source-line', String(token.map[0]))
      return original
        ? original(tokens, idx, options, env, self)
        : self.renderToken(tokens, idx, options)
    }
  }
  return md
}

let renderer: MarkdownIt | null = null

/**
 * Blanks out a leading YAML front matter block (MkDocs page meta data). The lines stay, so
 * source line numbers keep matching the editor.
 */
export function stripFrontMatter(source: string): string {
  return blankFrontMatter(source, parseFrontMatter(source).lines)
}

export interface RenderedPage {
  /** Sanitized HTML: the page header from the front matter, then the content. */
  html: string
  meta: PageMeta
  /** Set when the front matter could not be read; the preview shows it as a warning. */
  metaError?: string
}

const STATUS_LABELS: Record<string, string> = { new: 'New', deprecated: 'Deprecated' }

function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status.charAt(0).toUpperCase() + status.slice(1)
}

/** What Material shows of the front matter above the content: title, status and tags. */
function pageHeader(meta: PageMeta, hasHeading: boolean, error: string | undefined): string {
  const parts: string[] = []
  if (error) parts.push(`<p class="md-meta-error" role="note">${escapeHtml(error)}</p>`)
  const showTags = meta.tags.length > 0 && !meta.hide.includes('tags')
  if (showTags) {
    const tags = meta.tags.map((tag) => `<span class="md-tag">${escapeHtml(tag)}</span>`)
    parts.push(`<nav class="md-tags" aria-label="Tags">${tags.join('')}</nav>`)
  }
  const status = meta.status
    ? `<span class="md-status md-status--${escapeHtml(meta.status.toLowerCase())}">${escapeHtml(statusLabel(meta.status))}</span>`
    : ''
  // Material takes the title as the heading of a page without an h1; with `toc` `baselevel: 2`
  // the `#` of the text is an h2, so the title always shows
  if (meta.title && !hasHeading) {
    parts.push(
      `<h1 data-source-line="0">${escapeHtml(meta.title)}${status ? ` ${status}` : ''}</h1>`,
    )
  } else if (status) {
    parts.push(`<p class="md-status-line">${status}</p>`)
  }
  return parts.join('')
}

/** Renders a page: its front matter as meta data and header, and the content. */
export function renderPage(source: string): RenderedPage {
  renderer ??= createRenderer()
  const front = parseFrontMatter(source)
  const tokens = renderer.parse(blankFrontMatter(source, front.lines), {})
  const hasHeading = tokens.some((t) => t.type === 'heading_open' && t.tag === 'h1')
  const html =
    pageHeader(front.meta, hasHeading, front.error) +
    renderer.renderer.render(tokens, renderer.options, {})
  return {
    html: DOMPurify.sanitize(html, {
      ADD_ATTR: ['data-source-line', 'open', 'target'],
      ADD_TAGS: ['details', 'summary'],
    }),
    meta: front.meta,
    ...(front.error ? { metaError: front.error } : {}),
  }
}

/** Renders MkDocs flavoured markdown to sanitized HTML. */
export function renderMarkdown(source: string): string {
  return renderPage(source).html
}
