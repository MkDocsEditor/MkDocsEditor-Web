import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { DocumentModel, SectionModel } from '@/api'
import type { FolderTexts } from '@/stores/folderTexts'
import { useItemActionsStore } from '@/stores/itemActions'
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
    unavailable: documents.filter((d) => missing.includes(d.id)),
  }))
}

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
      folder: { title: string; path: string }
      pages: { text: string; header: { title: string; path: string; url?: string } }[]
      resolve(href: string): unknown
    }
    expect(options.folder).toEqual({ title: 'Rezepte', path: 'Rezepte' })
    expect(options.pages.map((p) => [p.header.title, p.header.path])).toEqual([
      ['Apfelkuchen mit Streuseln', 'Rezepte/Kuchen/Apfelkuchen.md'],
      ['Kürbissuppe', 'Rezepte/Kürbissuppe.md'],
    ])
    expect(options.pages[0]!.text).toBe(TEXTS['d-apfel'])
    // images arrive by their path from the top of the wiki
    expect(options.resolve('/Rezepte/Kuchen/apfel.png')).toMatchObject({ id: 'r-apfel' })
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
    ;[...document.querySelectorAll<HTMLElement>('.v-overlay--active button')]
      .find((b) => b.textContent?.trim() === 'Cancel')!
      .click()
    await flushPromises()
    expect(signal?.aborted).toBe(true)
    expect(actions.printingFolder).toBeNull()
    wrapper.unmount()
  })
})
