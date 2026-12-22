import { describe, expect, it } from 'vitest'

import { renderMarkdown, stripFrontMatter } from './render'

function dom(markdown: string): HTMLElement {
  const div = document.createElement('div')
  div.innerHTML = renderMarkdown(markdown)
  return div
}

describe('renderMarkdown', () => {
  it('renders links and images with raw spaces in the destination, like MkDocs', () => {
    const image = (markdown: string) => dom(markdown).querySelector('img')
    expect(image('![Liste](./Checkliste Erstausstattung.png)')?.getAttribute('src')).toBe(
      './Checkliste%20Erstausstattung.png',
    )
    const titled = image('![Liste](a b.png "Der Titel")')
    expect(titled?.getAttribute('src')).toBe('a%20b.png')
    expect(titled?.getAttribute('title')).toBe('Der Titel')
    expect(image('![Liste](a "b" c.png \'T\')')?.getAttribute('src')).toBe('a%20%22b%22%20c.png')
    expect(image('![Foto](Foto (2) neu.png)')?.getAttribute('src')).toBe('Foto%20(2)%20neu.png')
    expect(dom('[Seite](meine seite.md)').querySelector('a')?.getAttribute('href')).toBe(
      'meine%20seite.md',
    )
    expect(image('![Logo](logo.png "Titel")')?.getAttribute('src')).toBe('logo.png')
    expect(dom('[ref]: a b\n\n[ref]').querySelector('a')).toBeNull()
    expect(dom('[kein](a b').querySelector('a')).toBeNull()
  })

  it('renders admonitions with title and nested markdown', () => {
    const el = dom('!!! warning "Achtung"\n    Heiß, **nicht** anfassen.\n\nDanach.')
    const box = el.querySelector('div.admonition.warning')
    expect(box).not.toBeNull()
    expect(box?.querySelector('.admonition-title')?.textContent).toBe('Achtung')
    expect(box?.querySelector('strong')?.textContent).toBe('nicht')
    expect(el.querySelector(':scope > p')?.textContent).toBe('Danach.')
  })

  it('uses the type as title when none is given and supports collapsible blocks', () => {
    const el = dom('!!! note\n    Text\n\n??? tip "Mehr"\n    versteckt\n\n???+ info\n    offen')
    expect(el.querySelector('.admonition.note .admonition-title')?.textContent).toBe('Note')
    const details = el.querySelectorAll('details.admonition')
    expect(details).toHaveLength(2)
    expect(details[0]?.querySelector('summary')?.textContent).toBe('Mehr')
    expect(details[0]?.hasAttribute('open')).toBe(false)
    expect(details[1]?.hasAttribute('open')).toBe(true)
  })

  it('keeps blank lines inside an admonition body', () => {
    const el = dom('!!! note\n    eins\n\n    zwei\n\naußen')
    expect(el.querySelectorAll('.admonition p:not(.admonition-title)')).toHaveLength(2)
    expect(el.querySelector(':scope > p')?.textContent).toBe('außen')
  })

  it('renders task lists, tables, footnotes and marks', () => {
    const el = dom(
      '- [x] Mehl\n- [ ] Äpfel\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nText[^1] ==wichtig==\n\n[^1]: Fußnote',
    )
    const boxes = el.querySelectorAll<HTMLInputElement>('input[type=checkbox]')
    expect([...boxes].map((b) => b.checked)).toEqual([true, false])
    expect(el.querySelector('table td')?.textContent).toBe('1')
    expect(el.querySelector('.footnotes')?.textContent).toContain('Fußnote')
    expect(el.querySelector('mark')?.textContent).toBe('wichtig')
  })

  it('highlights known languages and escapes unknown ones', () => {
    const el = dom('```python\nprint("hi")\n```\n\n```nope\n<b>x</b>\n```')
    expect(el.querySelector('code.language-python .hljs-built_in')).not.toBeNull()
    expect(el.querySelectorAll('pre code')[1]?.textContent).toBe('<b>x</b>\n')
    expect(el.querySelector('pre b')).toBeNull()
  })

  it('reads the title and the first line number of a code block', () => {
    const el = dom('```js data-title="no" title="a b=c" linenums=7\nx\ny\n```')
    expect(el.querySelector('.filename')?.textContent).toBe('a b=c')
    expect(el.querySelector('.linenos')?.textContent).toBe('7\n8')
  })

  it.each([
    ['kotlin', 'val x = 1', '.hljs-keyword'],
    ['kt', 'fun main() {}', '.hljs-keyword'],
    ['go', 'func main() {}', '.hljs-keyword'],
    ['yaml', 'port: 8080', '.hljs-attr'],
    ['json', '{"a": true}', '.hljs-literal'],
    ['diff', '+added', '.hljs-addition'],
    ['dockerfile', 'FROM nginx', '.hljs-keyword'],
  ])('highlights %s', (language, code, selector) => {
    const el = dom(`\`\`\`${language}\n${code}\n\`\`\``)
    expect(el.querySelector(`pre.hljs ${selector}`)).not.toBeNull()
  })

  it('removes scripts and event handlers from raw HTML', () => {
    const el = dom('<img src="x.png" onerror="alert(1)">\n\n<script>alert(1)</script>')
    expect(el.querySelector('script')).toBeNull()
    expect(el.querySelector('img')?.getAttribute('onerror')).toBeNull()
  })

  it('marks blocks with their source line', () => {
    const el = dom('# Titel\n\nAbsatz')
    expect(el.querySelector('h2')?.dataset.sourceLine).toBe('0')
    expect(el.querySelector('p')?.dataset.sourceLine).toBe('2')
  })
})

describe('extensions of the wiki (mkdocs.yml)', () => {
  it('renders critic marks, also in a table cell, without their braces', () => {
    const el = dom('a {++neu++} {--alt--} {~~vorher~>nachher~~} {==**wichtig**==} {>>Notiz<<}')
    expect(el.querySelector('ins.critic')?.textContent).toBe('neu')
    expect([...el.querySelectorAll('del.critic')].map((e) => e.textContent)).toEqual([
      'alt',
      'vorher',
    ])
    expect(el.querySelectorAll('ins.critic')[1]?.textContent).toBe('nachher')
    expect(el.querySelector('mark.critic strong')?.textContent).toBe('wichtig')
    expect(el.querySelector('.critic.comment')?.textContent).toBe('Notiz')
    expect(el.textContent).not.toMatch(/[{}]/)

    const cell = dom('| a |\n|---|\n| {==nothing to pay at the door==} |').querySelector('td')
    expect(cell?.innerHTML).toBe('<mark class="critic">nothing to pay at the door</mark>')
  })

  it('renders raw HTML in table cells and image sizes from attr_list', () => {
    const el = dom(
      '| a | b |\n|---|---|\n| <mark>m</mark> | <span style="color: #81c784">g</span> |\n\n' +
        '![Plan](plan.png){ width="640" }',
    )
    expect(el.querySelector('td mark')?.textContent).toBe('m')
    expect(el.querySelector('td span')?.getAttribute('style')).toBe('color: #81c784')
    expect(el.querySelector('img')?.getAttribute('width')).toBe('640')
  })

  it('renders task lists inside admonitions, and collapsible blocks', () => {
    const el = dom(
      '!!! todo\n    - [ ] offen\n    - [x] erledigt\n\n??? info "Mehr"\n    versteckt',
    )
    const boxes = el.querySelectorAll('.admonition.todo input[type="checkbox"]')
    expect([...boxes].map((b) => (b as HTMLInputElement).checked)).toEqual([false, true])
    expect(el.querySelector('details.admonition.info > summary')?.textContent).toBe('Mehr')
  })

  it('gives headings their anchor and a permalink (toc)', () => {
    const el = dom('# Erste Hilfe\n\n# Erste Hilfe\n\n# Eigene {#mein-anker}\n\n###### Tief')
    // `baselevel: 2`: `#` is an h2, nothing goes deeper than h6
    expect(el.querySelector('h6')?.textContent).toBe('Tief¶')
    const ids = [...el.querySelectorAll('h2')].map((h) => h.id)
    expect(ids).toEqual(['erste-hilfe', 'erste-hilfe_1', 'mein-anker'])
    expect(el.querySelector('h2 a.headerlink')?.getAttribute('href')).toBe('#erste-hilfe')
  })

  it('numbers code lines and shows the title of a fence (codehilite, superfences)', () => {
    const el = dom(
      '```{.python title="start.py" linenums="3"}\na = 1\nb = 2\n```\n\n```\ntext\n```',
    )
    const [first, second] = el.querySelectorAll('.highlight')
    expect(first?.querySelector('.filename')?.textContent).toBe('start.py')
    expect(first?.querySelector('.linenos')?.textContent).toBe('3\n4')
    expect(first?.querySelector('code.language-python .hljs-number')).not.toBeNull()
    expect(first?.querySelector('code')?.textContent).toBe('a = 1\nb = 2\n')
    expect(second?.querySelector('.linenos')?.textContent).toBe('1')
    expect(second?.querySelector('code')?.textContent).toBe('text\n')
    // without a language nothing is guessed
    expect(second?.querySelector('code span')).toBeNull()
  })

  it('highlights inline code with a language (inlinehilite)', () => {
    const el = dom('`#!python print(1)` und `:::js x = 1` und `#!kein code`')
    const codes = el.querySelectorAll('code')
    expect(codes[0]?.textContent).toBe('print(1)')
    expect(codes[0]?.querySelector('.hljs-built_in')).not.toBeNull()
    expect(codes[1]?.className).toBe('highlight language-js')
    expect(codes[2]?.textContent).toBe('code')
  })

  it('links web addresses with a scheme or www., and mail addresses (magiclink)', () => {
    const hrefs = [...dom('https://a.de www.b.de c.de mail@d.de').querySelectorAll('a')].map((a) =>
      a.getAttribute('href'),
    )
    expect(hrefs).toEqual(['https://a.de', 'http://www.b.de', 'mailto:mail@d.de'])
  })

  it('replaces smart symbols, but not in code or web addresses (smartsymbols)', () => {
    const el = dom('(c) (tm) (r) c/o +/- --> <-- <--> =/= 1/2 3/4 1st 2nd 11th 2th `-->`')
    expect(el.querySelector('p')?.innerHTML).toBe(
      '© ™ ® ℅ ± → ← ↔ ≠ ½ ¾ 1<sup>st</sup> 2<sup>nd</sup> 11<sup>th</sup> 2th <code>--&gt;</code>',
    )
    expect(dom('https://a.de/1/2').querySelector('a')?.textContent).toBe('https://a.de/1/2')
  })

  it('renders subscript and strike through (tilde)', () => {
    const el = dom('H~2~O ~~weg~~ a~b c~')
    expect(el.querySelector('sub')?.textContent).toBe('2')
    expect(el.querySelector('s')?.textContent).toBe('weg')
    expect(el.querySelectorAll('sub')).toHaveLength(1)
  })
})

describe('stripFrontMatter', () => {
  it('removes YAML front matter', () => {
    expect(stripFrontMatter('---\ntitle: x\n---\n# Hi')).toBe('\n\n\n# Hi')
    expect(stripFrontMatter('# Hi\n---\n')).toBe('# Hi\n---\n')
  })
})
