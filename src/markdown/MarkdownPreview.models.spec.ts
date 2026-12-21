import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'

import { ApiClient, setApiClient } from '@/api'
import type { SectionModel } from '@/api'
import { clearModels } from '@/services/models'
import { useTreeStore } from '@/stores/tree'
import { createFetchMock, json } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'
import { mountWithPlugins } from '@/test/mount'
import { binaryStl } from '@/test/stlCube'

import MarkdownPreview from './MarkdownPreview.vue'

function tree(): SectionModel {
  const root = sampleTree()
  root.resources.push(
    {
      type: 'resource',
      id: 'r-halter',
      name: 'halter.stl',
      filesize: 684,
      modtime: '',
      model: true,
      thumbnail: true,
    },
    {
      type: 'resource',
      id: 'r-dose',
      name: 'dose.scad',
      filesize: 90,
      modtime: '',
      model: true,
      thumbnail: true,
    },
    { type: 'resource', id: 'r-alt', name: 'alt.stl', filesize: 684, modtime: '' },
    {
      type: 'resource',
      id: 'staged:r-neu',
      name: 'neu.stl',
      filesize: 684,
      modtime: '',
      pending: { reservationId: 'r-neu', state: 'staged' },
    },
    {
      type: 'resource',
      id: 'id-torte',
      name: 'torte.png',
      filesize: 100,
      modtime: '',
      pending: {
        reservationId: 'r-anna',
        state: 'uploading',
        received: 40,
        uploader: { accountId: 'a-anna', displayName: 'Anna', color: '#e91e63' },
      },
    },
    {
      type: 'resource',
      id: 'r-kaputt',
      name: 'kaputt.scad',
      filesize: 9,
      modtime: '',
      model: true,
    },
  )
  return root
}

async function setup(text: string) {
  clearModels()
  const mock = createFetchMock({
    'GET /section/': () => json(tree()),
    'GET /resource/r-halter/thumbnail/': () => new Response('png'),
    'GET /resource/r-dose/thumbnail/': () => new Response('png'),
    'GET /resource/r-halter/model/': () => new Response(binaryStl()),
    'GET /resource/r-dose/model/': () => new Response(binaryStl()),
    'GET /resource/r-alt/content/': () => new Response(binaryStl()),
    'GET /resource/r-kaputt/thumbnail/': () => json({ message: 'render failed' }, 422),
    'GET /resource/r-kaputt/model/': () =>
      new Response('ERROR: Parser error in line 3: syntax error', { status: 422 }),
  })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  URL.createObjectURL = vi.fn(() => 'blob:still')
  const source = ref(text)
  const Host = defineComponent({
    setup: () => () => h(MarkdownPreview, { text: source.value, sectionId: 's-kuchen' }),
  })
  const result = await mountWithPlugins(Host)
  mounted = result.wrapper
  await useTreeStore().load()
  await flushPromises()
  return { ...result, ...mock, source }
}

let mounted: { unmount(): void } | null = null

const previews = () => [...document.querySelectorAll('[data-testid="model-preview"]')]

describe('MarkdownPreview: 3D models', () => {
  afterEach(() => {
    // also after a failed test: an open viewer would stay open for the next one
    mounted?.unmount()
    mounted = null
    document.body.innerHTML = ''
  })

  it('shows a still of a model in place of its image, with its caption and file', async () => {
    const { wrapper, requests } = await setup('Vorher\n\n![Der Halter](../../halter.stl)')
    await vi.waitFor(() => expect(previews()).toHaveLength(1))
    expect(wrapper.find('img[src*="halter"]').exists()).toBe(false)
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="model-open"] img')?.getAttribute('src')).toBe(
        'blob:still',
      ),
    )
    const preview = previews()[0]!
    expect(preview.textContent).toContain('Der Halter')
    expect(preview.querySelector('[data-testid="model-file-link"]')?.getAttribute('href')).toBe(
      '/resource/r-halter',
    )
    // nothing large is downloaded before it is opened
    expect(requests.some((r) => /\/(model|content)\//.test(r.url))).toBe(false)
  })

  it('shows a box for a model that is not on the server yet, and fetches nothing', async () => {
    const { requests } = await setup('![Neu](../../neu.stl)')
    await vi.waitFor(() =>
      expect(document.querySelector('img[alt="Neu"]')?.getAttribute('src')).toMatch(
        /^data:image\/svg\+xml;charset=utf-8,.*Not%20on%20the%20server%20yet/,
      ),
    )
    expect(previews()).toHaveLength(0)
    expect(requests.some((r) => r.url.includes('r-neu'))).toBe(false)
  })

  it('shows a box for an image another browser still uploads, with its progress', async () => {
    const { requests } = await setup('![Torte](../../torte.png)')
    const image = () => document.querySelector('img[alt="Torte"]')
    await vi.waitFor(() =>
      expect(decodeURIComponent(image()?.getAttribute('src') ?? '')).toContain(
        'Waiting for upload from Anna, 40 %',
      ),
    )
    expect(image()!.classList.contains('preview-image-pending')).toBe(true)
    expect(requests.some((r) => r.url.includes('id-torte'))).toBe(false)
  })

  it('opens the viewer on a click, and keeps it while the text changes', async () => {
    const { wrapper, requests, source } = await setup('![Halter](../../halter.stl)')
    await vi.waitFor(() => expect(previews()).toHaveLength(1))
    ;(document.querySelector('[data-testid="model-open"]') as HTMLElement).click()
    // jsdom has no WebGL: the viewer says so
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="model-no-webgl"]')).not.toBeNull(),
    )
    expect(requests.filter((r) => r.url.includes('r-halter/model'))).toHaveLength(1)
    const figure = previews()[0]

    source.value = 'Neu davor\n\n![Halter](../../halter.stl)'
    await vi.waitFor(() => expect(wrapper.text()).toContain('Neu davor'))
    await flushPromises()
    expect(previews()[0]).toBe(figure)
    expect(document.querySelector('[data-testid="model-no-webgl"]')).not.toBeNull()
  })

  it('gives two images of the same model a viewer each', async () => {
    await setup('![Halter](../../halter.stl)\n\n![Halter](../../halter.stl)')
    await vi.waitFor(() => expect(previews()).toHaveLength(2))
    ;(previews()[1]!.querySelector('[data-testid="model-open"]') as HTMLElement).click()
    await flushPromises()
    const stills = previews().map((p) => !!p.querySelector('[data-testid="model-open"]'))
    expect(stills).toEqual([true, false])
  })

  it('keeps the viewer at its image when an image of the model with other alt text comes above', async () => {
    const { source } = await setup('![Halter](../../halter.stl)')
    await vi.waitFor(() => expect(previews()).toHaveLength(1))
    ;(document.querySelector('[data-testid="model-open"]') as HTMLElement).click()
    await flushPromises()
    source.value = '![Oben](../../halter.stl)\n\n![Halter](../../halter.stl)'
    await vi.waitFor(() => expect(previews()).toHaveLength(2))
    await flushPromises()
    const stills = previews().map((p) => !!p.querySelector('[data-testid="model-open"]'))
    expect(stills).toEqual([true, false])
  })

  it('keeps only two viewers open', async () => {
    await setup('![a](../../halter.stl)\n\n![b](../../dose.scad)\n\n![c](../../alt.stl)')
    await vi.waitFor(() => expect(previews()).toHaveLength(3))
    const open = (index: number) =>
      (previews()[index]!.querySelector('[data-testid="model-open"]') as HTMLElement).click()
    open(0)
    await flushPromises()
    open(1)
    await flushPromises()
    open(2)
    await flushPromises()
    const stills = previews().map((p) => !!p.querySelector('[data-testid="model-open"]'))
    expect(stills).toEqual([true, false, false])
  })

  it("shows a tile without a still, and OpenSCAD's message when the model does not render", async () => {
    await setup('![Kaputt](../../kaputt.scad)')
    await vi.waitFor(() => expect(previews()).toHaveLength(1))
    await flushPromises()
    // no broken image: an icon, the caption and the link to the file
    expect(document.querySelector('[data-testid="model-open"] img')).toBeNull()
    expect(previews()[0]!.textContent).toContain('Kaputt')
    expect(document.querySelector('[data-testid="model-file-link"]')).not.toBeNull()
    ;(document.querySelector('[data-testid="model-open"]') as HTMLElement).click()
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="model-render-error"]')?.textContent).toContain(
        'Parser error in line 3',
      ),
    )
  })
})
