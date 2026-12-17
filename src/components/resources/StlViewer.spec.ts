import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, shallowRef } from 'vue'

import { parseStl } from '@/services/stl'
import { mountWithPlugins } from '@/test/mount'
import { asciiStl, cubeTriangles } from '@/test/stlCube'

import StlViewer from './StlViewer.vue'

/** jsdom has no WebGL: a renderer that draws nothing. */
vi.mock('three', async (importOriginal) => {
  const three = await importOriginal<typeof import('three')>()
  class FakeRenderer {
    domElement = document.createElement('canvas')
    setPixelRatio() {}
    setSize() {}
    render() {}
    dispose() {}
    forceContextLoss() {}
  }
  return { ...three, WebGLRenderer: FakeRenderer }
})

const cube = (size: number, height: number) => parseStl(asciiStl(cubeTriangles(size, height)))

describe('StlViewer', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    )
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it('swaps a new version of the model in place and keeps the view', async () => {
    const mesh = shallowRef(cube(20, 20))
    const Host = defineComponent({ setup: () => () => h(StlViewer, { mesh: mesh.value }) })
    const { wrapper } = await mountWithPlugins(Host)
    await flushPromises()
    const viewer = () => document.querySelector<HTMLElement>('[data-testid="stl-viewer"]')!
    const canvas = viewer().querySelector('canvas')
    const view = viewer().dataset.view
    expect(view).toMatch(/^[-\d.,]+;[-\d.,]+$/)

    // much larger: framing it again would move the camera
    mesh.value = cube(200, 120)
    await flushPromises()
    expect(viewer().querySelector('canvas')).toBe(canvas)
    expect(viewer().dataset.view).toBe(view)

    // "Reset the view" frames the new model
    await wrapper.find('[data-testid="stl-reset"]').trigger('click')
    await flushPromises()
    expect(viewer().dataset.view).not.toBe(view)
    wrapper.unmount()
  })
})
