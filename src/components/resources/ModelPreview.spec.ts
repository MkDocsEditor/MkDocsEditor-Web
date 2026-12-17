/* eslint-disable vue/one-component-per-file -- a stand-in for the viewer and a host of previews */
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, onMounted, onUnmounted, shallowRef, watch } from 'vue'

import { ApiClient, setApiClient } from '@/api'
import type { ResourceModel } from '@/api'
import { activeModels } from '@/services/activeModels'
import { clearModels } from '@/services/models'
import { createFetchMock } from '@/test/fetchMock'
import { mountWithPlugins } from '@/test/mount'
import { binaryStl, cubeTriangles } from '@/test/stlCube'

import ModelPreview from './ModelPreview.vue'

/** The viewer, counted: a viewer that goes frees its WebGL context when it unmounts. */
const viewers = vi.hoisted(() => ({ mounted: 0, unmounted: 0, meshes: 0, triangles: 0 }))
vi.mock('@/components/resources/StlViewer.vue', () => ({
  __esModule: true,
  default: defineComponent({
    props: { mesh: { type: Object, required: true } },
    setup(props) {
      watch(
        () => props.mesh,
        () => viewers.meshes++,
      )
      watch(
        () => (props.mesh as { triangles: number }).triangles,
        (n) => (viewers.triangles = n),
        { immediate: true },
      )
      onMounted(() => viewers.mounted++)
      onUnmounted(() => viewers.unmounted++)
      return () => h('div', { 'data-testid': 'fake-viewer' })
    },
  }),
}))

/** IntersectionObserver, driven by the test. */
class FakeObserver {
  static all: FakeObserver[] = []
  disconnected = false
  constructor(readonly callback: (entries: { isIntersecting: boolean }[]) => void) {
    FakeObserver.all.push(this)
  }
  observe() {}
  disconnect() {
    this.disconnected = true
  }
  leave() {
    this.callback([{ isIntersecting: false }])
  }
}

const model = (id: string): ResourceModel => ({
  type: 'resource',
  id,
  name: `${id}.stl`,
  filesize: 684,
  modtime: '',
  model: true,
})

async function setup(ids: string[], slow: string[] = []) {
  clearModels()
  const routes = Object.fromEntries(
    ids.map((id) => [
      `GET /resource/${id}/model/`,
      () =>
        slow.includes(id) ? new Promise<Response>(() => undefined) : new Response(binaryStl()),
    ]),
  )
  const mock = createFetchMock(routes)
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  const Host = defineComponent({
    setup: () => () =>
      ids.map((id) => h(ModelPreview, { key: id, resource: model(id), alt: id, modelKey: id })),
  })
  const result = await mountWithPlugins(Host)
  await flushPromises()
  return { ...result, ...mock }
}

const openButtons = () => [...document.querySelectorAll<HTMLElement>('[data-testid="model-open"]')]
async function open(id: string) {
  document.querySelector<HTMLElement>(`[title="Show ${id} in 3D"]`)!.click()
  await flushPromises()
  await vi.dynamicImportSettled()
  await flushPromises()
}

describe('ModelPreview', () => {
  beforeEach(() => {
    viewers.mounted = 0
    viewers.unmounted = 0
    viewers.meshes = 0
    FakeObserver.all = []
    vi.stubGlobal('IntersectionObserver', FakeObserver)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it('closes the viewer opened first when a third opens, which frees its context', async () => {
    const { wrapper } = await setup(['a', 'b', 'c'])
    await open('a')
    await open('b')
    expect(viewers.mounted).toBe(2)
    await open('c')
    expect(viewers.mounted).toBe(3)
    expect(viewers.unmounted).toBe(1)
    expect(document.querySelectorAll('[data-testid="fake-viewer"]')).toHaveLength(2)
    expect(openButtons().map((b) => b.title)).toEqual(['Show a in 3D'])
    wrapper.unmount()
  })

  it('shows the loading box only until the model is there', async () => {
    const loading = () => document.querySelectorAll('.model-preview__loading')
    const { wrapper } = await setup(['a', 'b'], ['b'])
    await open('b')
    expect(loading()).toHaveLength(1)
    await open('a')
    expect(document.querySelectorAll('[data-testid="fake-viewer"]')).toHaveLength(1)
    // only the one of b, still loading: none under the viewer of a
    expect(loading()).toHaveLength(1)
    wrapper.unmount()
  })

  it('goes back to its still when it scrolls far out of view', async () => {
    const { wrapper } = await setup(['a'])
    await open('a')
    expect(viewers.mounted).toBe(1)
    FakeObserver.all[0]!.leave()
    await flushPromises()
    expect(viewers.unmounted).toBe(1)
    expect(openButtons()).toHaveLength(1)
    expect(activeModels.value).toEqual([])
    wrapper.unmount()
  })

  it('stops the download of a viewer that closes before its model is there', async () => {
    const { wrapper, fetchFn } = await setup(['a', 'b', 'c'], ['a'])
    await open('a')
    const download = vi.mocked(fetchFn).mock.calls[0]![1]!.signal!
    expect(download.aborted).toBe(false)
    await open('b')
    await open('c')
    expect(download.aborted).toBe(true)
    wrapper.unmount()
  })

  it('lets go of everything when it goes', async () => {
    const { wrapper } = await setup(['a', 'b'])
    await open('a')
    wrapper.unmount()
    expect(viewers.unmounted).toBe(1)
    expect(FakeObserver.all.every((observer) => observer.disconnected)).toBe(true)
    expect(activeModels.value).toEqual([])
  })

  describe('a new version of the model', () => {
    async function setupLive(answers: (() => Response | Promise<Response>)[]) {
      clearModels()
      let calls = 0
      const mock = createFetchMock({
        'GET /resource/a/model/': () => answers[Math.min(calls++, answers.length - 1)]!(),
      })
      setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
      const resource = shallowRef<ResourceModel>({ ...model('a'), modtime: '1' })
      const Host = defineComponent({
        setup: () => () => h(ModelPreview, { resource: resource.value, alt: 'a', modelKey: 'a' }),
      })
      const result = await mountWithPlugins(Host)
      await flushPromises()
      await open('a')
      return { ...result, ...mock, resource }
    }
    const stl = () => new Response(binaryStl())

    it('swaps in the new model without a new viewer', async () => {
      const { wrapper, requests, resource } = await setupLive([stl])
      expect(viewers.mounted).toBe(1)
      resource.value = { ...resource.value, modelRevision: 'r2' }
      await flushPromises()
      expect(requests).toHaveLength(2)
      expect(viewers.mounted).toBe(1)
      expect(viewers.unmounted).toBe(0)
      expect(viewers.meshes).toBe(1)
      wrapper.unmount()
    })

    it('loads nothing again when the tree loads again for other files', async () => {
      const { wrapper, requests, resource } = await setupLive([stl])
      // the tree gives new objects with the same revision
      resource.value = { ...resource.value }
      await flushPromises()
      expect(requests).toHaveLength(1)
      expect(viewers.meshes).toBe(0)
      wrapper.unmount()
    })

    it('keeps the model shown when the new version fails, with the message over it', async () => {
      const failing = () =>
        new Response(JSON.stringify({ message: 'ERROR: syntax error' }), { status: 422 })
      const { wrapper, resource } = await setupLive([stl, failing])
      resource.value = { ...resource.value, modelRevision: 'r2' }
      await flushPromises()
      expect(document.querySelectorAll('[data-testid="fake-viewer"]')).toHaveLength(1)
      expect(document.querySelector('[data-testid="model-render-error"]')?.textContent).toContain(
        'syntax error',
      )
      expect(viewers.unmounted).toBe(0)
      wrapper.unmount()
    })

    it('does not swap in a version that a newer one overtook', async () => {
      let finishSlow: (response: Response) => void = () => undefined
      const slow = () => new Promise<Response>((resolve) => (finishSlow = resolve))
      // the first version has 12 triangles, the overtaken one 2, the newest 4
      const { wrapper, resource } = await setupLive([
        stl,
        slow,
        () => new Response(binaryStl(cubeTriangles().slice(0, 4))),
      ])
      expect(viewers.triangles).toBe(12)
      resource.value = { ...resource.value, modelRevision: 'r2' }
      await flushPromises()
      resource.value = { ...resource.value, modelRevision: 'r3' }
      await flushPromises()
      expect(viewers.triangles).toBe(4)
      finishSlow(new Response(binaryStl(cubeTriangles().slice(0, 2))))
      await flushPromises()
      expect(viewers.triangles).toBe(4)
      wrapper.unmount()
    })

    it('keeps the message of a failed version, with progress, until a new one works', async () => {
      const failing = () =>
        new Response(JSON.stringify({ message: 'ERROR: syntax error' }), { status: 422 })
      let finish: (response: Response) => void = () => undefined
      const pending = () => new Promise<Response>((resolve) => (finish = resolve))
      const { wrapper, resource } = await setupLive([stl, failing, pending])
      resource.value = { ...resource.value, modelRevision: 'r2' }
      await flushPromises()
      const banner = () => document.querySelector('[data-testid="model-render-error"]')
      expect(banner()).not.toBeNull()

      resource.value = { ...resource.value, modelRevision: 'r3' }
      await flushPromises()
      expect(banner()).not.toBeNull()
      expect(document.querySelector('[data-testid="model-reloading"]')).not.toBeNull()

      finish(new Response(binaryStl()))
      await flushPromises()
      expect(banner()).toBeNull()
      expect(document.querySelector('[data-testid="model-reloading"]')).toBeNull()
      wrapper.unmount()
    })
  })

  it('keeps a still that loads while the tree loads again', async () => {
    let finish: (response: Response) => void = () => undefined
    const mock = createFetchMock({
      'GET /resource/a/thumbnail/': () => new Promise<Response>((resolve) => (finish = resolve)),
    })
    setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
    URL.createObjectURL = vi.fn(() => 'blob:still')
    const resource = shallowRef<ResourceModel>({ ...model('a'), thumbnail: true })
    const Host = defineComponent({
      setup: () => () => h(ModelPreview, { resource: resource.value, alt: 'a', modelKey: 'a' }),
    })
    const { wrapper } = await mountWithPlugins(Host)
    await flushPromises()
    // the tree loads again for another file: a new object, the same revision
    resource.value = { ...resource.value }
    await flushPromises()
    finish(new Response('png'))
    await flushPromises()
    expect(document.querySelector('[data-testid="model-open"] img')?.getAttribute('src')).toBe(
      'blob:still',
    )
    wrapper.unmount()
  })
})
