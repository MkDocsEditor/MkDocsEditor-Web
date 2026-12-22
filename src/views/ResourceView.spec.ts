import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'

import { ApiClient, setApiClient } from '@/api'
import { showInTreeRequest } from '@/composables/showInTree'
import { clearModels } from '@/services/models'
import { clearResourceUrls, resourceObjectUrl } from '@/services/resourceUrls'
import { useLiveStore } from '@/stores/live'
import { useNotifyStore } from '@/stores/notify'
import { useTreeStore } from '@/stores/tree'
import { createFetchMock, json } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'
import { asciiStl, binaryStl, cubeTriangles } from '@/test/stlCube'
import { mountWithPlugins } from '@/test/mount'

import DeleteDialogs from '@/components/tree/DeleteDialogs.vue'

import ResourceView from './ResourceView.vue'

/** The page with the delete dialog of the app shell. */
const WithDialogs = defineComponent({
  props: { id: { type: String, required: true } },
  setup: (props) => () => [h(ResourceView, { id: props.id }), h(DeleteDialogs)],
})

let cubeSize = 20

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>'

async function setup(id: string, { treeFirst = false } = {}) {
  clearModels()
  URL.revokeObjectURL = vi.fn()
  clearResourceUrls()
  const tree = sampleTree()
  tree.resources.push({
    type: 'resource',
    id: 'r-text',
    name: 'notes.txt',
    filesize: 5,
    modtime: '',
  })
  tree.resources.push({
    type: 'resource',
    id: 'r-diagram',
    name: 'diagram.svg',
    filesize: 41,
    modtime: '',
  })
  tree.resources.push(
    { type: 'resource', id: 'r-cube', name: 'Würfel.stl', filesize: 684, modtime: '' },
    {
      type: 'resource',
      id: 'r-halter',
      name: 'Halter',
      mimeType: 'model/stl',
      filesize: 900,
      modtime: '',
    },
    { type: 'resource', id: 'r-kaputt', name: 'kaputt.stl', filesize: 5, modtime: '' },
    {
      type: 'resource',
      id: 'r-dose',
      name: 'dose.scad',
      mimeType: 'application/x-openscad',
      kind: 'text',
      model: true,
      filesize: 30,
      modtime: '',
    },
    {
      type: 'resource',
      id: 'r-falsch',
      name: 'falsch.scad',
      model: true,
      filesize: 9,
      modtime: '',
    },
    {
      type: 'resource',
      id: 'r-log',
      name: 'server.log',
      filesize: 6 * 1024 * 1024,
      modtime: '',
    },
    { type: 'resource', id: 'r-archiv', name: 'Fotos.zip', filesize: 9, modtime: '' },
    {
      type: 'resource',
      id: 'r-riesig',
      name: 'riesig.stl',
      filesize: 60 * 1024 * 1024,
      modtime: '',
    },
  )
  const mock = createFetchMock({
    'GET /section/': () => json(tree),
    'GET /resource/r-text/content/': () => new Response('Hallo Welt'),
    'GET /resource/r-log/content/': () => new Response('Zeile 1'),
    'GET /resource/r-apfel/content/': () => new Response('png'),
    'GET /resource/r-diagram/content/': () => new Response(SVG),
    'GET /resource/r-cube/content/': () =>
      new Response(cubeSize === 20 ? binaryStl() : binaryStl(cubeTriangles(cubeSize, 10))),
    'GET /resource/r-halter/content/': () => new Response(asciiStl(cubeTriangles(40, 12.5))),
    'GET /resource/r-kaputt/content/': () => new Response('hallo'),
    'GET /resource/r-dose/content/': () => new Response('cube([20, 20, 20]);'),
    'GET /resource/r-dose/model/': () => new Response(binaryStl()),
    'GET /resource/r-falsch/content/': () => new Response('cube(;'),
    'GET /resource/r-falsch/model/': () =>
      json({ message: 'ERROR: Parser error in line 1: syntax error' }, 422),
    'DELETE /resource/r-text/': () => new Response(null, { status: 204 }),
  })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  let kept = new Blob()
  URL.createObjectURL = vi.fn((blob: Blob) => {
    kept = blob
    return 'blob:apfel'
  })
  // reads the bytes behind the object URL
  vi.stubGlobal('fetch', () => Promise.resolve({ blob: () => Promise.resolve(kept) }))
  // coming from another page of the app, the tree is there before the page
  const pinia = createPinia()
  setActivePinia(pinia)
  if (treeFirst) await useTreeStore().load()
  const result = await mountWithPlugins(WithDialogs, {
    props: { id },
    initialPath: `/resource/${id}`,
    pinia,
  })
  await useTreeStore().load()
  await flushPromises()
  return { ...result, ...mock, tree, pinia }
}

describe('ResourceView', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it('shows a text file with its path', async () => {
    const { wrapper } = await setup('r-text')
    expect(wrapper.find('[data-testid="resource-title"]').text()).toBe('notes.txt')
    expect(wrapper.find('[data-testid="resource-path"]').text()).toContain('notes.txt')
    await vi.waitFor(() =>
      expect(wrapper.find('[data-testid="resource-preview"]').text()).toBe('Hallo Welt'),
    )
    wrapper.unmount()
  })

  it.each([
    ['a text file', 'r-text'],
    ['a picture', 'r-apfel'],
    ['a model', 'r-cube'],
  ])('can replace %s offline that was open before', async (_, id) => {
    const { wrapper } = await setup(id)
    useLiveStore().connectionLost = true
    await vi.waitFor(() =>
      expect(
        wrapper.get('[data-testid="resource-replace"]').attributes('disabled'),
      ).toBeUndefined(),
    )
    expect(wrapper.find('[data-testid="resource-replace-blocked"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows a large text file without keeping it in memory', async () => {
    const { wrapper } = await setup('r-log')
    await vi.waitFor(() =>
      expect(wrapper.find('[data-testid="resource-preview"]').text()).toBe('Zeile 1'),
    )
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    useLiveStore().connectionLost = true
    await flushPromises()
    // opening it again does not help
    expect(wrapper.get('[data-testid="resource-replace-blocked"]').text()).toBe(
      'Download the file once while online to replace it offline.',
    )
    wrapper.unmount()
  })

  it('shows a large text file from the bytes a download left here', async () => {
    const { wrapper, requests, pinia, tree } = await setup('r-log')
    const downloads = () => requests.filter((r) => r.url.includes('/r-log/content/')).length
    expect(downloads()).toBe(1)
    wrapper.unmount()
    const log = tree.resources.find((r) => r.id === 'r-log')!
    await resourceObjectUrl(log)
    expect(downloads()).toBe(2)
    const again = await mountWithPlugins(WithDialogs, {
      props: { id: 'r-log' },
      initialPath: '/resource/r-log',
      pinia,
    })
    await vi.waitFor(() =>
      expect(again.wrapper.find('[data-testid="resource-preview"]').text()).toBe('Zeile 1'),
    )
    expect(downloads()).toBe(2)
    again.wrapper.unmount()
  })

  it.each(['r-riesig', 'r-archiv'])('says why %s cannot be replaced offline', async (id) => {
    const { wrapper } = await setup(id)
    const button = () => wrapper.get('[data-testid="resource-replace"]')
    expect(button().attributes('disabled')).toBeUndefined()
    useLiveStore().connectionLost = true
    await flushPromises()
    expect(button().attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-testid="resource-replace-blocked"]').text()).toBe(
      'Download the file once while online to replace it offline.',
    )
    wrapper.unmount()
  })

  it('shows an image', async () => {
    const { wrapper } = await setup('r-apfel')
    expect(wrapper.find('[data-testid="resource-path"]').text()).toContain(
      'Rezepte/Kuchen/apfel.png',
    )
    await vi.waitFor(() =>
      expect(wrapper.find('[data-testid="resource-preview"] img').attributes('src')).toBe(
        'blob:apfel',
      ),
    )
    // a picture copies fine with the browser's own "Copy image"
    expect(wrapper.find('[data-testid="copy-svg"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('copies an SVG as SVG, not as a picture', async () => {
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const { wrapper } = await setup('r-diagram')
    await vi.waitFor(() => expect(wrapper.find('[data-testid="copy-svg"]').exists()).toBe(true))
    await wrapper.find('[data-testid="copy-svg"]').trigger('click')
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(SVG))
    expect(useNotifyStore().queue.at(-1)?.text).toBe('SVG copied')
    wrapper.unmount()
  })

  it('shows the file in the tree', async () => {
    const { wrapper } = await setup('r-text')
    await wrapper.find('[data-testid="show-in-tree"]').trigger('click')
    expect(showInTreeRequest.value).toEqual({ id: 'r-text' })
    wrapper.unmount()
  })

  it('deletes and goes back to the folder', async () => {
    const { wrapper, router, requests } = await setup('r-text')
    await wrapper.find('[data-testid="resource-delete"]').trigger('click')
    await flushPromises()
    ;(document.querySelector('[data-testid="confirm-button"]') as HTMLElement).click()
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'DELETE')).toBe(true))
    await flushPromises()
    expect(useNotifyStore().queue.at(-1)?.text).toBe('Deleted “notes.txt”')
    expect(router.currentRoute.value.name).toBe('files')
    wrapper.unmount()
  })

  it('shows a file another browser still uploads, with nothing to download or change', async () => {
    const { wrapper, requests } = await setup('id-torte')
    useTreeStore().setPending([
      {
        type: 'resource',
        id: 'id-torte',
        name: 'torte.png',
        path: 'Rezepte/Kuchen/torte.png',
        filesize: 100,
        modtime: '',
        mimeType: 'image/png',
        pending: {
          reservationId: 'r-anna',
          state: 'registered',
          uploader: { accountId: 'a-anna', displayName: 'Anna', color: '#e91e63' },
        },
      },
    ])
    await vi.waitFor(() =>
      expect(wrapper.find('[data-testid="resource-pending"]').text()).toContain(
        'Only the browser that added this file has it',
      ),
    )
    expect(wrapper.find('[data-testid="show-in-tree"]').exists()).toBe(true)
    for (const action of ['resource-upload-cancel', 'resource-upload-retry', 'resource-delete'])
      expect(wrapper.find(`[data-testid="${action}"]`).exists()).toBe(false)
    await flushPromises()
    // its bytes are not on the server yet
    expect(requests.some((r) => /id-torte\/(content|thumbnail|model)\//.test(r.url))).toBe(false)
    wrapper.unmount()
  })

  it('says when the file does not exist', async () => {
    const { wrapper } = await setup('r-gone')
    expect(wrapper.text()).toContain('This file does not exist')
    wrapper.unmount()
  })

  describe('3D models', () => {
    it('shows the size of a model, and says so when the browser cannot draw it', async () => {
      const { wrapper } = await setup('r-cube')
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="stl-dimensions"]')?.textContent).toContain(
          '20 × 20 × 20 mm · 12 triangles',
        ),
      )
      expect(wrapper.text()).toContain('3D model (STL)')
      // jsdom has no WebGL
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="stl-no-webgl"]')).not.toBeNull(),
      )
      wrapper.unmount()
    })

    it('knows a model by its type, and reads ASCII', async () => {
      const { wrapper } = await setup('r-halter')
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="stl-dimensions"]')?.textContent).toContain(
          '40 × 40 × 12.5 mm',
        ),
      )
      wrapper.unmount()
    })

    it('shows an OpenSCAD file as its rendered model and as its source', async () => {
      const { wrapper, requests } = await setup('r-dose')
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="stl-dimensions"]')?.textContent).toContain(
          '20 × 20 × 20 mm',
        ),
      )
      await vi.waitFor(() => expect(wrapper.text()).toContain('cube([20, 20, 20]);'))
      expect(wrapper.text()).toContain('3D model (OpenSCAD)')
      expect(requests.some((r) => r.url.includes('r-dose/model'))).toBe(true)
      wrapper.unmount()
    })

    it('shows a new version of the model when it changes, and only then', async () => {
      cubeSize = 20
      const { wrapper, requests, tree } = await setup('r-cube')
      const dimensions = () => document.querySelector('[data-testid="stl-dimensions"]')?.textContent
      await vi.waitFor(() => expect(dimensions()).toContain('20 × 20 × 20 mm'))
      const downloads = () => requests.filter((r) => r.url.includes('r-cube/content')).length

      // the tree loads again for another file: nothing to load
      await useTreeStore().load()
      await flushPromises()
      expect(downloads()).toBe(1)

      // the file was replaced
      cubeSize = 50
      tree.resources.find((r) => r.id === 'r-cube')!.modtime = '2026-12-17T10:00:00Z'
      await useTreeStore().load()
      await vi.waitFor(() => expect(dimensions()).toContain('50 × 50 × 10 mm'))
      expect(downloads()).toBe(2)
      cubeSize = 20
      wrapper.unmount()
    })

    it('shows the model when the tree was there before the page', async () => {
      const { wrapper } = await setup('r-dose', { treeFirst: true })
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="stl-dimensions"]')?.textContent).toContain(
          '20 × 20 × 20 mm',
        ),
      )
      await vi.waitFor(() => expect(wrapper.text()).toContain('cube([20, 20, 20]);'))
      wrapper.unmount()
    })

    it("shows OpenSCAD's message when the file does not render", async () => {
      const { wrapper } = await setup('r-falsch')
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="model-render-error"]')?.textContent).toContain(
          'Parser error in line 1',
        ),
      )
      await vi.waitFor(() => expect(wrapper.text()).toContain('cube(;'))
      wrapper.unmount()
    })

    it('says why a model is not shown', async () => {
      const broken = await setup('r-kaputt')
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="stl-problem"]')).not.toBeNull(),
      )
      broken.wrapper.unmount()
      document.body.innerHTML = ''
      const large = await setup('r-riesig')
      expect(document.querySelector('[data-testid="stl-too-large"]')?.textContent).toContain(
        'larger than 50.0 MB',
      )
      expect(large.requests.some((r) => r.url.includes('r-riesig/content'))).toBe(false)
      large.wrapper.unmount()
    })
  })
})
