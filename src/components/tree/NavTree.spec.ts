import { flushPromises } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'

import { ApiClient, setApiClient } from '@/api'
import { takeCreated } from '@/services/newDocument'
import { useNotifyStore } from '@/stores/notify'
import { useTreeStore } from '@/stores/tree'
import { createFetchMock, json, reservationsRoute } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'
import { memoryPageQueue, setPageQueue } from '@/sync/pageQueue'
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
  // pages created in one test stay out of the next
  setPageQueue(memoryPageQueue())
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

  it('creates a page in the folder in this browser and opens it', async () => {
    const reservations = reservationsRoute()
    const { wrapper, router } = await treeWithDialogs(reservations.routes)
    await pick(wrapper, 's-urlaub', 'item-new-document')
    expect(document.body.textContent).toContain('New page')
    await enterName('Rom.md')
    await vi.waitFor(() =>
      expect(router.currentRoute.value.fullPath).toMatch(/^\/document\/[0-9a-f-]{36}$/),
    )
    const id = String(router.currentRoute.value.params.id)
    // the editor puts the cursor where the text of the new page begins
    expect(takeCreated(id)).toBe(true)
    await vi.waitFor(() =>
      expect(reservations.items).toContainEqual(
        expect.objectContaining({ reservationId: id, type: 'document', path: 'Urlaub/Rom.md' }),
      ),
    )
    wrapper.unmount()
  })

  it('creates a folder in the folder in this browser', async () => {
    const reservations = reservationsRoute()
    const { wrapper } = await treeWithDialogs(reservations.routes)
    await pick(wrapper, 's-urlaub', 'item-new-section')
    expect(document.body.textContent).toContain('New folder')
    await enterName('Rom')
    await vi.waitFor(() =>
      expect(useNotifyStore().queue.map((n) => n.text)).toContain('Created folder “Rom”'),
    )
    await vi.waitFor(() =>
      expect(reservations.items).toContainEqual(
        expect.objectContaining({ type: 'section', path: 'Urlaub/Rom' }),
      ),
    )
    wrapper.unmount()
  })

  it('uploads chosen files into the folder', async () => {
    const reservations = reservationsRoute()
    const { wrapper } = await treeWithDialogs(reservations.routes)
    const input = document.querySelector('[data-testid="tree-file-input"]') as HTMLInputElement
    const click = vi.spyOn(input, 'click').mockImplementation(() => {})
    await pick(wrapper, 's-urlaub', 'item-upload')
    expect(click).toHaveBeenCalledOnce()
    Object.defineProperty(input, 'files', {
      value: [new File(['abc'], 'Strand.jpg', { type: 'image/jpeg' })],
      configurable: true,
    })
    input.dispatchEvent(new Event('change'))
    await vi.waitFor(() => expect(reservations.items[0]?.path).toBe('Urlaub/Strand.jpg'))
    expect(useNotifyStore().queue.map((n) => n.text)).toContain('Added “Strand.jpg”')
    wrapper.unmount()
  })
})
