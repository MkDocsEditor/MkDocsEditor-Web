import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'

import { ApiClient, setApiClient } from '@/api'
import { usePagesStore } from '@/stores/pages'
import { useTreeStore } from '@/stores/tree'
import { recordSearch } from '@/sync/searchHistory'
import { createFetchMock, json } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'
import { mountWithPlugins } from '@/test/mount'

import SearchDialog from './SearchDialog.vue'

const q = (selector: string) => document.querySelector<HTMLElement>(selector)
const qa = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]

async function setup() {
  const mock = createFetchMock({ 'GET /section/': () => json(sampleTree()) })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  const open = ref(false)
  const Host = defineComponent({
    setup: () => () =>
      h(SearchDialog, {
        modelValue: open.value,
        'onUpdate:modelValue': (value: boolean) => (open.value = value),
      }),
  })
  const result = await mountWithPlugins(Host)
  await useTreeStore().load()
  open.value = true
  await flushPromises()
  return { ...result, open }
}

async function type(text: string): Promise<void> {
  const input = q('[data-testid="search-input"] input') as HTMLInputElement
  input.value = text
  // past the debounce of the input, without waiting for it
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  input.dispatchEvent(new Event('input'))
  await flushPromises()
  vi.advanceTimersByTime(320)
  vi.useRealTimers()
  await flushPromises()
}

describe('SearchDialog', () => {
  afterEach(() => {
    localStorage.clear()
    document.body.innerHTML = ''
  })

  it('offers recent searches, searches for a chosen one, and shows them again when cleared', async () => {
    setActivePinia(createPinia())
    recordSearch('', 'Kuchen', Date.parse('2026-12-01T10:00:00Z'))
    recordSearch('', 'Rezepte', Date.parse('2026-12-01T11:00:00Z'))
    const { wrapper } = await setup()
    expect(qa('[data-testid="search-recent-term"]').map((e) => e.textContent?.trim())).toEqual([
      'Rezepte',
      'Kuchen',
    ])

    qa('[data-testid="search-recent-term"]')[1]!.click()
    await vi.waitFor(() => expect(qa('[data-testid="search-result"]').length).toBeGreaterThan(0))
    expect(q('[data-testid="search-recent"]')).toBeNull()
    expect((q('[data-testid="search-input"] input') as HTMLInputElement).value).toBe('Kuchen')

    await type('')
    expect(qa('[data-testid="search-recent-term"]').map((e) => e.textContent?.trim())).toEqual([
      'Kuchen',
      'Rezepte',
    ])
    wrapper.unmount()
  })

  it('says when the term is too short instead of showing no results', async () => {
    const { wrapper } = await setup()
    await type('k')
    expect(q('[data-testid="search-too-short"]')?.textContent).toContain('at least 2 characters')
    expect(document.body.textContent).not.toContain('Nothing found')
    await type('xyzzy')
    expect(q('[data-testid="search-too-short"]')).toBeNull()
    expect(document.body.textContent).toContain('Nothing found')
    wrapper.unmount()
  })

  it('shows matches and excerpts of pages, with the term marked', async () => {
    const { wrapper } = await setup()
    usePagesStore().edited('d-index', '# Start\n\nEin Kürbis und noch ein Kürbis')
    await type('kürbis')
    // listed by its name as MkDocs shows it: the first heading
    const row = qa('[data-testid="search-result"]').find((e) => e.textContent?.includes('Start'))!
    expect(row.querySelector('[data-testid="search-match-count"]')?.textContent).toContain(
      '2 matches',
    )
    expect(row.textContent).toContain('Top level')
    const excerpt = row.querySelector('[data-testid="search-excerpt"]')!
    expect(excerpt.textContent).toContain('Start')
    expect([...excerpt.querySelectorAll('mark')].map((m) => m.textContent)).toEqual([
      'Kürbis',
      'Kürbis',
    ])
    wrapper.unmount()
  })

  it('colours excerpts like the editor, page by page, with the term marked on top', async () => {
    const { wrapper } = await setup()
    // the link starts before the excerpt, which begins 20 characters before the match
    const link = `[ein sehr langer Linktext ${'x'.repeat(40)} mit Kürbis](seite.md)`
    usePagesStore().edited('d-index', `---\ntitle: Kürbis\n---\n\n${link} und **fett**`)
    await type('kürbis')
    const excerpts = () => qa('[data-testid="search-excerpt"]')
    await vi.waitFor(() => expect(excerpts()[1]?.querySelector('span[class]')).toBeTruthy())
    const [front, body] = excerpts() as [HTMLElement, HTMLElement]
    // the front matter line is coloured as in the editor (a setext heading there)
    expect(front.querySelector('mark')?.className).toMatch(/\S/)
    // in the cut link: the link text has the colour of links, the match keeps its mark
    const coloured = [...body.querySelectorAll('span[class]')].map((s) => s.textContent)
    expect(coloured.join('')).toContain('mit ')
    expect([...body.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['Kürbis'])
    wrapper.unmount()
  })

  it('shows counts of folders and the size of files', async () => {
    const { wrapper } = await setup()
    await type('rezepte')
    const folder = qa('[data-testid="search-result"]')[0]!
    expect(folder.textContent).toContain('1 page · 1 folder')
    await type('kuchen')
    const kuchen = qa('[data-testid="search-result"]').find((r) =>
      r.textContent?.includes('Kuchen'),
    )!
    expect(kuchen.textContent).toContain('1 page · 2 files')
    await type('logo')
    expect(qa('[data-testid="search-result"]')[0]!.textContent).toMatch(/\d+ (B|KB|MB)/)
    wrapper.unmount()
  })

  it('says that pages are still being fetched', async () => {
    const { wrapper } = await setup()
    usePagesStore().progress = { done: 3, total: 10 }
    await type('kuchen')
    expect(q('[data-testid="search-progress"]')?.textContent).toContain('3 of 10')
    wrapper.unmount()
  })
})
