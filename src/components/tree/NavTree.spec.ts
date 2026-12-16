import { flushPromises } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'

import { ApiClient, setApiClient } from '@/api'
import { takeCreated } from '@/services/newDocument'
import { useNotifyStore } from '@/stores/notify'
import { useTreeStore } from '@/stores/tree'
import { createFetchMock, json } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'
import { mountWithPlugins } from '@/test/mount'

import CreateDialogs from './CreateDialogs.vue'
import NavTree from './NavTree.vue'

async function titles(showFiles: boolean) {
  const { wrapper } = await mountWithPlugins(NavTree, {
    props: {
      section: sampleTree(),
      depth: 0,
      opened: new Set(['s-rezepte', 's-kuchen']),
      showFiles,
    },
  })
  const result = {
    resources: wrapper.findAll('[data-testid="tree-resource"]').map((i) => i.text()),
    documents: wrapper.findAll('[data-testid="tree-document"]').map((i) => i.text()),
  }
  wrapper.unmount()
  return result
}

describe('NavTree', () => {
  it('lists files after the pages of each open folder', async () => {
    const { resources, documents } = await titles(true)
    // the index of the top folder is "Home", as in MkDocs
    expect(documents).toEqual(['Apfelkuchen', 'Kürbissuppe', 'Home'])
    expect(resources).toEqual(['apfel.png', 'Plan (alt).pdf', 'logo.png'])
  })

  it('hides files when asked', async () => {
    expect((await titles(false)).resources).toEqual([])
  })
})

/** The tree with the dialogs of the app shell, on a fake server. */
async function treeWithDialogs(extraRoutes: Parameters<typeof createFetchMock>[0] = {}) {
  const mock = createFetchMock({ 'GET /section/': () => json(sampleTree()), ...extraRoutes })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  const WithDialogs = defineComponent({
    setup: () => () => [
      h(NavTree, { section: sampleTree(), depth: 0, opened: new Set<string>() }),
      h(CreateDialogs),
    ],
  })
  const result = await mountWithPlugins(WithDialogs)
  await useTreeStore().load()
  await flushPromises()
  return { ...result, ...mock }
}

/** Right-clicks the row of the folder `id` and picks the menu entry `testid`. */
async function pick(wrapper: VueWrapper, id: string, testid: string) {
  await wrapper.get(`[data-item-id="${id}"]`).trigger('contextmenu')
  await flushPromises()
  ;(document.querySelector(`[data-testid="${testid}"]`) as HTMLElement).click()
  await flushPromises()
}

async function enterName(name: string) {
  const input = document.querySelector('[data-testid="name-input"] input') as HTMLInputElement
  input.value = name
  input.dispatchEvent(new Event('input'))
  await flushPromises()
  ;(document.querySelector('[data-testid="name-confirm"]') as HTMLElement).click()
  await flushPromises()
}

describe('NavTree context menu of a folder', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('creates a page in the folder and opens it', async () => {
    const { wrapper, router, requests } = await treeWithDialogs({
      'POST /document/': () =>
        json({ type: 'document', id: 'd-new', name: 'Rom', filesize: 0, modtime: '', url: '' }),
    })
    await pick(wrapper, 's-urlaub', 'item-new-document')
    expect(document.body.textContent).toContain('New page')
    await enterName('Rom.md')
    const post = requests.find((r) => r.method === 'POST')
    expect(JSON.parse(post?.body as string)).toEqual({ parent: 's-urlaub', name: 'Rom' })
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/document/d-new'))
    // the editor puts the cursor where the text of the new page begins
    expect(takeCreated('d-new')).toBe(true)
    wrapper.unmount()
  })

  it('creates a folder in the folder', async () => {
    const { wrapper, requests } = await treeWithDialogs({
      'POST /section/': () =>
        json({
          type: 'section',
          id: 's-new',
          name: 'Rom',
          documents: [],
          subsections: [],
          resources: [],
        }),
    })
    await pick(wrapper, 's-urlaub', 'item-new-section')
    expect(document.body.textContent).toContain('New folder')
    await enterName('Rom')
    const post = requests.find((r) => r.method === 'POST')
    expect(post?.url).toContain('/section/')
    expect(JSON.parse(post?.body as string)).toEqual({ parent: 's-urlaub', name: 'Rom' })
    await vi.waitFor(() =>
      expect(useNotifyStore().queue.map((n) => n.text)).toContain('Created folder “Rom”'),
    )
    wrapper.unmount()
  })

  it('uploads chosen files into the folder', async () => {
    const { wrapper, requests } = await treeWithDialogs({
      'POST /resource/s-urlaub/Strand.jpg/': () =>
        json({ type: 'resource', id: 'r-strand', name: 'Strand.jpg', filesize: 3, modtime: '' }),
    })
    const input = document.querySelector('[data-testid="tree-file-input"]') as HTMLInputElement
    const click = vi.spyOn(input, 'click').mockImplementation(() => {})
    await pick(wrapper, 's-urlaub', 'item-upload')
    expect(click).toHaveBeenCalledOnce()
    Object.defineProperty(input, 'files', {
      value: [new File(['abc'], 'Strand.jpg', { type: 'image/jpeg' })],
      configurable: true,
    })
    input.dispatchEvent(new Event('change'))
    await vi.waitFor(() =>
      expect(
        requests.some((r) => r.method === 'POST' && r.url.includes('/resource/s-urlaub/')),
      ).toBe(true),
    )
    await vi.waitFor(() =>
      expect(useNotifyStore().queue.map((n) => n.text)).toContain('Uploaded “Strand.jpg”'),
    )
    wrapper.unmount()
  })
})
