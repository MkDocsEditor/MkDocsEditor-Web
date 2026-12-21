/**
 * Smoke test of the standalone renderer in `dist-preview/`: run `npm run build:preview` first.
 * It loads the script the way a WebView does, without any modules or network, and renders a
 * page. A broken bundle fails here, before it reaches the Android app.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { JSDOM } from 'jsdom'

const script = readFileSync('dist-preview/mkdocs-renderer.js', 'utf8')
const css = readFileSync('dist-preview/mkdocs-renderer.css', 'utf8')
const printCss = readFileSync('dist-preview/mkdocs-renderer-print.css', 'utf8')

assert.doesNotMatch(script, /\bimport\s*\(/, 'the script must not load chunks')
assert.doesNotMatch(script, /^\s*(import|export)\s/m, 'the script must not be a module')

const { window } = new JSDOM('<!doctype html><body><p id="page">untouched</p></body>', {
  runScripts: 'outside-only',
})
const before = window.document.documentElement.outerHTML
const globalsBefore = new Set(Object.getOwnPropertyNames(window))
window.eval(script)

const added = Object.getOwnPropertyNames(window).filter((name) => !globalsBefore.has(name))
assert.deepEqual(added, ['MkDocsRenderer'], 'the only new global')
assert.equal(window.document.documentElement.outerHTML, before, 'loading touches no document')

const html = window.MkDocsRenderer.renderMarkdown(
  [
    '---',
    'title: front matter',
    '---',
    '# Title',
    '',
    '![Plan](./my plan.png)',
    '',
    '!!! warning "Careful"',
    '    Inside',
    '',
    '```python',
    'def f(): pass',
    '```',
    '',
    '<script>window.hacked = true</script>',
  ].join('\n'),
)
const page = window.document.createElement('div')
page.innerHTML = html

// toc `baselevel: 2`: the front matter title is the h1, `#` an h2 with its permalink
assert.equal(page.querySelector('h1')?.textContent, 'front matter')
assert.equal(page.querySelector('h2')?.textContent, 'Title¶')
assert.equal(page.querySelector('h2')?.getAttribute('data-source-line'), '3')
assert.equal(page.querySelector('img')?.getAttribute('src'), './my%20plan.png')
assert.equal(page.querySelector('.admonition.warning .admonition-title')?.textContent, 'Careful')
assert.ok(page.querySelector('pre.hljs .hljs-keyword'), 'code is highlighted')
assert.equal(page.querySelector('script'), null, 'the output is sanitized')
assert.ok(!html.includes('title:'), 'front matter is not rendered as text')

// the languages the Android app had before it used this bundle, including aliases of them
for (const language of [
  'bash',
  'c',
  'cpp',
  'csharp',
  'cs',
  'css',
  'diff',
  'dockerfile',
  'go',
  'graphql',
  'gql',
  'ini',
  'java',
  'javascript',
  'jsx',
  'json',
  'kotlin',
  'less',
  'lua',
  'makefile',
  'markdown',
  'nginx',
  'objectivec',
  'objc',
  'perl',
  'php',
  'php-template',
  'plaintext',
  'powershell',
  'python',
  'python-repl',
  'r',
  'ruby',
  'rb',
  'rust',
  'scss',
  'shell',
  'sql',
  'swift',
  'typescript',
  'tsx',
  'vbnet',
  'vb',
  'wasm',
  'xml',
  'yaml',
]) {
  const fence = window.MkDocsRenderer.renderMarkdown(`\`\`\`${language}\nx\n\`\`\``)
  assert.ok(fence.includes(`class="language-${language}"`), `highlights ${language}`)
}

// printing (print.ts): a page without images, so jsdom needs to load nothing
const printed = window.document.createElement('div')
printed.className = 'markdown-preview'
printed.innerHTML = window.MkDocsRenderer.renderMarkdown(
  '# Title\n\n??? note "Closed"\n    Inside\n\n[Other](../Other/Page.md#part) [Web](https://example.com)',
)
window.document.body.append(printed)
const result = await window.MkDocsRenderer.prepareForPrint(printed, {
  resolveImage: async (src) => src,
  modelStill: async () => null,
  header: { title: 'Title', path: 'Folder/Page.md', changed: '2026-12-21T10:00:00Z', id: 'd1' },
  webClientUrl: 'https://wiki.example.com',
  linkTarget: (path) => (path === 'Other/Page.md' ? { type: 'document', id: 'd2' } : null),
})
// an array of the page's realm
assert.equal(result.missingImages.length, 0)
assert.ok(printed.querySelector('details')?.open, 'collapsible admonitions print open')
assert.equal(
  printed.querySelector('a.print-wiki-link')?.getAttribute('href'),
  'https://wiki.example.com/document/d2',
)
assert.equal(
  printed.querySelector('.print-header__meta a')?.getAttribute('href'),
  'https://wiki.example.com/document/d1',
)
assert.equal(printed.querySelector('.print-header h2')?.textContent, 'Title¶', 'title not twice')
printed.remove()

// for printing, images are held back until prepareForPrint gives them their pictures
const held = window.MkDocsRenderer.renderForPrint('![A](a.png)')
assert.match(held, /data-resource-src="a.png"/)
assert.doesNotMatch(held, / src=/)

// a folder: a contents page, the links between the pages inside the document
const folderPages = ['Kitchen/index.md', 'Kitchen/Oven.md'].map((path, index) => {
  const article = window.document.createElement('article')
  article.className = 'markdown-preview'
  article.innerHTML = window.MkDocsRenderer.renderMarkdown(
    index === 0 ? '# Kitchen\n\n[Oven](Oven.md#door)' : '# Oven\n\n## Door\n\n[Back](index.md)',
  )
  window.document.body.append(article)
  return { root: article, header: { title: index === 0 ? 'Kitchen' : 'Oven', path } }
})
const folderResult = await window.MkDocsRenderer.prepareFolderForPrint({
  resolveImage: async (src) => src,
  modelStill: async () => null,
  folder: { title: 'Kitchen', path: 'Kitchen' },
  pages: folderPages,
})
assert.equal(folderResult.missingImages.length, 0)
assert.ok(window.document.querySelector('nav.print-contents + #print-page-1'), 'contents first')
assert.equal(folderPages[0].root.querySelector('p a')?.getAttribute('href'), '#p2-door')
assert.ok(window.document.getElementById('p2-door'), 'the heading ids are those of their page')
assert.equal(folderPages[1].root.querySelector('p a')?.getAttribute('href'), '#print-page-1')
window.document.body.replaceChildren()

assert.match(css, /\.markdown-preview/)
assert.doesNotMatch(css, /@font-face|@media print/, 'printing has a stylesheet of its own')
assert.ok(css.length < 20_000, 'every preview loads this stylesheet: keep it small')
for (const sheet of [css, printCss]) {
  assert.doesNotMatch(sheet, /url\((?!data:)/, 'the stylesheets load nothing')
  assert.doesNotMatch(sheet, /--v-/, 'the stylesheets must not depend on Vuetify')
  assert.doesNotMatch(sheet, /overflow-y|height:\s*100%/, 'the layout belongs to the clients')
}

// the print stylesheet, which only the print template loads: everything under @media print but
// its fonts, which are inlined
assert.match(printCss, /^@media print\{/, 'the print rules apply only on paper')
assert.match(printCss, /\.markdown-preview/)
assert.match(printCss, /@page\{/)
const faces = printCss.match(/@font-face\{[^}]*\}/g) ?? []
assert.equal(faces.length, 12, 'Noto Sans (4 styles) and Noto Sans Mono (2), Latin and Latin-Ext')
for (const face of faces) assert.match(face, /url\(data:font\/woff2;base64,/, 'fonts are inlined')

console.log(
  'preview bundle ok:',
  script.length,
  'bytes of script,',
  css.length,
  'bytes of css,',
  printCss.length,
  'bytes of print css',
)
