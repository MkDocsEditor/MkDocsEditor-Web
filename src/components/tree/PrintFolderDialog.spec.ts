import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { DocumentModel, SectionModel } from '@/api'
import { renderForPrint } from '@/markdown/print'
import type { FolderTexts } from '@/stores/folderTexts'
import { useItemActionsStore } from '@/stores/itemActions'
import { useNotifyStore } from '@/stores/notify'
import { useTreeStore } from '@/stores/tree'
import { createFetchMock, json } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'
import { mountWithPlugins } from '@/test/mount'

import PrintFolderDialog from './PrintFolderDialog.vue'

const { limits, folderTexts, printFolder } = vi.hoisted(() => ({
  limits: { pages: 100, images: 300 },
  folderTexts:
    vi.fn<
      (documents: DocumentModel[], options: { signal?: AbortSignal }) => Promise<FolderTexts>
    >(),
  printFolder: vi.fn<(options: unknown) => Promise<{ missingImages: string[]; printed: boolean }>>(
    async () => ({ missingImages: [], printed: true }),
  ),
}))
vi.mock('@/services/folderPrint', async (actual) => ({
  ...(await actual<typeof import('@/services/folderPrint')>()),
  FOLDER_PRINT_LIMITS: limits,
}))
vi.mock('@/stores/folderTexts', () => ({ folderTexts }))
vi.mock('@/services/printPage', async (actual) => ({
  ...(await actual<typeof import('@/services/printPage')>()),
  printFolder,
}))

const TEXTS: Record<string, string> = {
  'd-apfel': '# Apfelkuchen mit Streuseln\n\n![Apfel](apfel.png)',
  'd-suppe': '# Kürbissuppe\n\nHeiß.',
}

/** Answers with the texts above; `missing` are not on this device. */
function texts(missing: string[] = []) {
  folderTexts.mockImplementation(async (documents) => ({
    texts: new Map(
      documents.filter((d) => !missing.includes(d.id)).map((d) => [d.id, TEXTS[d.id]!]),
    ),
    unavailable: documents
      .filter((d) => missing.includes(d.id))
      .map((document) => ({ document, reason: 'offline' as const })),
  }))
}

const clickCancel = () =>
  [...document.querySelectorAll<HTMLElement>('.v-overlay--active button')]
    .find((b) => b.textContent?.trim() === 'Cancel')!
    .click()
const card = () => document.querySelector('[data-testid="print-folder-dialog"]')
const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)

async function setup() {
  const mock = createFetchMock({ 'GET /section/': () => json(sampleTree()) })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  const mounted = await mountWithPlugins(PrintFolderDialog)
  await useTreeStore().load()
  const actions = useItemActionsStore()
  const open = async (id = 's-rezepte') => {
    actions.printFolder(useTreeStore().get(id) as SectionModel)
    await vi.waitFor(() => expect(byTestId('print-folder-summary')).not.toBeNull())
  }
  return { ...mounted, actions, open }
}

describe('PrintFolderDialog', () => {
  beforeEach(() => {
    Object.assign(limits, { pages: 100, images: 300 })
    texts()
  })
  afterEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
  })

  it('says what it prints, then prints the pages with the subfolders first', async () => {
    const { open, actions, wrapper } = await setup()
    await open()
    expect(byTestId('print-folder-summary')!.textContent).toContain(
      '2 pages with 1 image from “Rezepte”',
    )
    expect(byTestId('print-folder-warning')).toBeNull()
    byTestId('print-folder-confirm')!.click()
    await vi.waitFor(() => expect(printFolder).toHaveBeenCalledTimes(1))
    const options = printFolder.mock.calls[0]![0] as {
      folder: { title: string; path: string; id?: string }
      pages: {
        text: string
        html?: string
        header: { title: string; path: string; id?: string }
      }[]
      resolve(href: string): unknown
      itemAt(path: string): unknown
    }
    expect(options.folder).toEqual({ title: 'Rezepte', path: 'Rezepte', id: 's-rezepte' })
    expect(options.pages.map((p) => [p.header.title, p.header.path, p.header.id])).toEqual([
      ['Apfelkuchen mit Streuseln', 'Rezepte/Kuchen/Apfelkuchen.md', 'd-apfel'],
      ['Kürbissuppe', 'Rezepte/Kürbissuppe.md', 'd-suppe'],
    ])
    expect(options.pages[0]!.text).toBe(TEXTS['d-apfel'])
    // rendered once, when the dialog counted the images
    expect(options.pages.map((p) => p.html)).toEqual(
      options.pages.map((p) => renderForPrint(p.text)),
    )
    // images arrive by their path from the top of the wiki
    expect(options.resolve('/Rezepte/Kuchen/apfel.png')).toMatchObject({ id: 'r-apfel' })
    // links to pages that are not printed find them by their path from the top of the wiki
    expect(options.itemAt('index.md')).toMatchObject({ id: 'd-index' })
    await vi.waitFor(() => expect(actions.printingFolder).toBeNull())
    wrapper.unmount()
  })

  it('offers only the first level above the page limit, and fetches no more', async () => {
    limits.pages = 1
    const { open, wrapper } = await setup()
    await open()
    expect(folderTexts.mock.calls[0]![0].map((d) => d.id)).toEqual(['d-suppe'])
    expect(byTestId('print-folder-summary')!.textContent).toContain('1 page with 0 images')
    expect(byTestId('print-folder-warning')!.textContent).toContain(
      'With its subfolders it has 2 pages, more than 1',
    )
    wrapper.unmount()
  })

  it('offers only the first level above the image limit', async () => {
    limits.images = 0
    const { open, wrapper } = await setup()
    await open()
    expect(byTestId('print-folder-summary')!.textContent).toContain('1 page with 0 images')
    expect(byTestId('print-folder-warning')!.textContent).toContain(
      'With its subfolders it has 1 images, more than 0',
    )
    wrapper.unmount()
  })

  it('prints a large folder without subfolders whole, with a warning', async () => {
    limits.pages = 0
    const { open, wrapper } = await setup()
    await open('s-kuchen')
    expect(folderTexts.mock.calls[0]![0].map((d) => d.id)).toEqual(['d-apfel'])
    expect(byTestId('print-folder-summary')!.textContent).toContain('1 page with 1 image')
    expect(byTestId('print-folder-warning')!.textContent).toContain(
      '1 page with 1 image is a lot: the print may take a long while.',
    )
    expect(byTestId('print-folder-warning')!.textContent).not.toContain('subfolders')
    wrapper.unmount()
  })

  it('warns about many images without subfolders too', async () => {
    limits.images = 0
    const { open, wrapper } = await setup()
    await open('s-kuchen')
    expect(byTestId('print-folder-warning')!.textContent).toContain('is a lot')
    wrapper.unmount()
  })

  it('says why pages are left out', async () => {
    folderTexts.mockImplementationOnce(async (documents) => ({
      texts: new Map([['d-suppe', TEXTS['d-suppe']!]]),
      unavailable: documents
        .filter((d) => d.id === 'd-apfel')
        .map((document) => ({ document, reason: 'gone' as const })),
    }))
    const { open, wrapper } = await setup()
    await open()
    expect(byTestId('print-folder-unavailable')!.textContent).toContain(
      'Not on the server any more, so left out: “Apfelkuchen”.',
    )
    wrapper.unmount()
  })

  it('shows how many pictures are loaded, and stops the print on Cancel', async () => {
    let signal: AbortSignal | undefined
    printFolder.mockImplementationOnce((options) => {
      const o = options as { signal: AbortSignal; progress(done: number, total: number): void }
      signal = o.signal
      o.progress(3, 7)
      return new Promise((_, reject) =>
        o.signal.addEventListener('abort', () => reject(o.signal.reason)),
      )
    })
    const { open, actions, wrapper } = await setup()
    await open()
    byTestId('print-folder-confirm')!.click()
    await vi.waitFor(() =>
      expect(byTestId('print-folder-progress')?.textContent).toContain(
        'Loading the pictures… 3 / 7',
      ),
    )
    clickCancel()
    await flushPromises()
    expect(signal?.aborted).toBe(true)
    expect(actions.printingFolder).toBeNull()
    expect(useNotifyStore().queue).toHaveLength(0)
    wrapper.unmount()
  })

  it('goes away without an error when another print stops this one', async () => {
    printFolder.mockImplementationOnce(async () => {
      throw new DOMException('replaced', 'AbortError')
    })
    const { open, actions, wrapper } = await setup()
    await open()
    byTestId('print-folder-confirm')!.click()
    await vi.waitFor(() => expect(actions.printingFolder).toBeNull())
    expect(useNotifyStore().queue).toHaveLength(0)
    wrapper.unmount()
  })

  it('names the pages it cannot get and leaves them out', async () => {
    texts(['d-apfel'])
    const { open, wrapper } = await setup()
    await open()
    expect(byTestId('print-folder-summary')!.textContent).toContain('1 page with 0 images')
    expect(byTestId('print-folder-unavailable')!.textContent).toContain(
      'so left out: “Apfelkuchen”',
    )
    wrapper.unmount()
  })

  it('asks before printing with images that could not be loaded', async () => {
    let answer: Promise<boolean> | undefined
    printFolder.mockImplementationOnce(async (options) => {
      answer = (options as { confirmMissing(n: string[]): Promise<boolean> }).confirmMissing([
        'Apfel',
      ])
      return { missingImages: ['Apfel'], printed: await answer }
    })
    const { open, actions, wrapper } = await setup()
    await open()
    byTestId('print-folder-confirm')!.click()
    await vi.waitFor(() =>
      expect(byTestId('print-folder-missing')?.textContent).toContain(
        'The image "Apfel" could not be loaded.',
      ),
    )
    byTestId('print-folder-anyway')!.click()
    expect(await answer).toBe(true)
    await vi.waitFor(() => expect(actions.printingFolder).toBeNull())
    wrapper.unmount()
  })

  it('stops getting the pages when it is closed', async () => {
    let signal: AbortSignal | undefined
    folderTexts.mockImplementationOnce((_, options) => {
      signal = options.signal
      return new Promise(() => {})
    })
    const { actions, wrapper } = await setup()
    actions.printFolder(useTreeStore().get('s-rezepte') as SectionModel)
    await vi.waitFor(() => expect(card()?.textContent).toContain('Getting the pages… 0 / 2'))
    clickCancel()
    await flushPromises()
    expect(signal?.aborted).toBe(true)
    expect(actions.printingFolder).toBeNull()
    wrapper.unmount()
  })
})
