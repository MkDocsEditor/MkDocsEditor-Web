import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { nextTick, reactive } from 'vue'

import { ApiClient, setApiClient } from '@/api'
import type { SectionModel } from '@/api'
import { clearResourceUrls } from '@/services/resourceUrls'
import { useTreeStore } from '@/stores/tree'
import { createFetchMock, json } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'
import { mountWithPlugins } from '@/test/mount'

import MarkdownPreview from './MarkdownPreview.vue'

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>'

let failLogo = false

async function setup(text: string, tree: () => SectionModel = sampleTree) {
  clearResourceUrls()
  let downloads = 0
  const mock = createFetchMock({
    'GET /section/': () => json(tree()),
    'GET /resource/r-logo/content/': () =>
      failLogo ? new Response('', { status: 502 }) : new Response(`png ${++downloads}`),
    'GET /resource/r-diagram/content/': () => new Response(SVG),
    'GET /resource/r-logo-moved/content/': () => new Response('png moved'),
  })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  let urls = 0
  URL.createObjectURL = vi.fn(() => (++urls === 1 ? 'blob:logo' : `blob:logo-${urls}`))
  URL.revokeObjectURL = vi.fn()
  // the props of the preview, which the test may change
  const props = reactive({ text, sectionId: 's-kuchen' })
  const result = await mountWithPlugins(MarkdownPreview, { props })
  await useTreeStore().load()
  await flushPromises()
  return { ...result, ...mock, props }
}

/** The pointer moves onto an element (jsdom has no PointerEvent). */
async function pointAt(element: Element): Promise<void> {
  element.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
  await nextTick()
}

describe('MarkdownPreview', () => {
  it('loads relative images from resources with auth', async () => {
    const { wrapper } = await setup('![Logo](../../logo.png)')
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('img').attributes('src')).toBe('blob:logo'))
    wrapper.unmount()
  })

  it('shows the new content of an image that was replaced', async () => {
    let modtime = '2026-11-01T10:00:00Z'
    const tree = () => {
      const root = sampleTree()
      root.resources[0]!.modtime = modtime
      return root
    }
    const { wrapper } = await setup('![Logo](../../logo.png)', tree)
    await vi.waitFor(() => expect(wrapper.find('img').attributes('src')).toBe('blob:logo'))

    // the previous test's URLs, revoked by setup
    vi.mocked(URL.revokeObjectURL).mockClear()

    // the same tree again: nothing to download
    await useTreeStore().load()
    await flushPromises()
    expect(wrapper.find('img').attributes('src')).toBe('blob:logo')
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)

    // an upload replaced the file; the events socket makes the tree load again
    modtime = '2026-11-01T10:05:00Z'
    await useTreeStore().load()
    await vi.waitFor(() => expect(wrapper.find('img').attributes('src')).toBe('blob:logo-2'))
    // something may still show or download the old version
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('asks again for an image that failed to load when the tree loads again', async () => {
    failLogo = true
    const { wrapper } = await setup('![Logo](../../logo.png)')
    await vi.waitFor(() => expect(wrapper.find('img').classes()).toContain('preview-image-missing'))

    failLogo = false
    await useTreeStore().load()
    await vi.waitFor(() => expect(wrapper.find('img').attributes('src')).toBe('blob:logo'))
    expect(wrapper.find('img').classes()).not.toContain('preview-image-missing')
    wrapper.unmount()
  })

  it('never lets the browser load an image the tree does not know', async () => {
    const { wrapper } = await setup('![weg](fehlt.png) ![Web](https://example.org/a.png)')
    const [missing, web] = wrapper.findAll('img')
    // the browser would ask the web server for `fehlt.png`
    await vi.waitFor(() => expect(missing!.classes()).toContain('preview-image-missing'))
    expect(missing!.attributes('src')).toBeUndefined()
    expect(missing!.attributes('data-resource-src')).toBe('fehlt.png')
    expect(web!.attributes('src')).toBe('https://example.org/a.png')
    wrapper.unmount()
  })

  it('keeps the picture of a moved image until its new link resolves', async () => {
    let moved = false
    const tree = () => {
      const root = sampleTree()
      if (moved) {
        const logo = root.resources.pop()!
        root.subsections[0]!.resources.push({ ...logo, id: 'r-logo-moved' })
      }
      return root
    }
    const { wrapper, props } = await setup('![Logo](../../logo.png)', tree)
    await vi.waitFor(() => expect(wrapper.find('img').attributes('src')).toBe('blob:logo'))

    // the server rewrote the link; the new text comes before the new tree
    props.text = '![Logo](../logo.png)'
    await vi.waitFor(() =>
      expect(wrapper.find('img').attributes('data-resource-src')).toBe('../logo.png'),
    )
    await flushPromises()
    expect(wrapper.find('img').attributes('src')).toBe('blob:logo')
    expect(wrapper.find('img').classes()).not.toContain('preview-image-missing')

    moved = true
    await useTreeStore().load()
    await vi.waitFor(() => expect(wrapper.find('img').attributes('src')).toBe('blob:logo-2'))
    expect(wrapper.find('img').classes()).not.toContain('preview-image-missing')
    wrapper.unmount()
  })

  it("typing a new image above an existing one never shows another image's picture", async () => {
    const { wrapper, props } = await setup('![](../../logo.png)')
    await vi.waitFor(() => expect(wrapper.find('img').attributes('src')).toBe('blob:logo'))
    const pictures: (string | null)[] = []
    const observer = new MutationObserver(() =>
      pictures.push(wrapper.findAll('img')[0]?.element.getAttribute('src') ?? null),
    )
    observer.observe(wrapper.element, { subtree: true, childList: true, attributes: true })

    // a half-typed image above it (the editor closed the bracket), also without alt text
    props.text = '![](pics/ne)\n\n![](../../logo.png)'
    await vi.waitFor(() => expect(wrapper.findAll('img')).toHaveLength(2))
    await flushPromises()
    observer.disconnect()
    const [typed, logo] = wrapper.findAll('img')
    expect(typed!.attributes('src')).toBeUndefined()
    expect(typed!.classes()).toContain('preview-image-missing')
    expect(logo!.attributes('src')).toBe('blob:logo')
    expect(pictures).not.toContain('blob:logo')
    wrapper.unmount()
  })

  it('shows an image whose link stops resolving as missing after a while', async () => {
    const { wrapper, props } = await setup('![Logo](../../logo.png)')
    await vi.waitFor(() => expect(wrapper.find('img').attributes('src')).toBe('blob:logo'))
    vi.useFakeTimers()
    try {
      props.text = '![Logo](../../logo2.png)'
      await vi.advanceTimersByTimeAsync(200)
      expect(wrapper.find('img').attributes('data-resource-src')).toBe('../../logo2.png')
      expect(wrapper.find('img').attributes('src')).toBe('blob:logo')

      // the text changing elsewhere does not keep it longer
      await vi.advanceTimersByTimeAsync(2000)
      props.text = 'Hallo\n\n![Logo](../../logo2.png)'
      await vi.advanceTimersByTimeAsync(200)
      expect(wrapper.find('img').attributes('src')).toBe('blob:logo')

      await vi.advanceTimersByTimeAsync(1000)
      expect(wrapper.find('img').attributes('src')).toBeUndefined()
      expect(wrapper.find('img').classes()).toContain('preview-image-missing')
    } finally {
      vi.useRealTimers()
    }
    wrapper.unmount()
  })

  it('offers to copy an SVG image as SVG while the pointer is on it', async () => {
    const tree = () => {
      const root = sampleTree()
      root.resources.push({
        type: 'resource',
        id: 'r-diagram',
        name: 'diagram.svg',
        filesize: 41,
        modtime: '',
      })
      return root
    }
    const { wrapper } = await setup('![Plan](../../diagram.svg)\n\n![Logo](../../logo.png)', tree)
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await flushPromises()
    const [plan, logo] = wrapper.findAll('img')

    await pointAt(logo!.element)
    expect(wrapper.find('[data-testid="copy-svg"]').exists()).toBe(false)

    await pointAt(plan!.element)
    await wrapper.find('[data-testid="copy-svg"]').trigger('click')
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(SVG))

    await wrapper.find('.markdown-preview-frame').trigger('mouseleave')
    expect(wrapper.find('[data-testid="copy-svg"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('offers to copy an SVG image to the keyboard, between the image and what follows', async () => {
    const tree = () => {
      const root = sampleTree()
      const image = { type: 'resource' as const, filesize: 41, modtime: '' }
      root.resources.push({ ...image, id: 'r-diagram', name: 'diagram.svg' })
      return root
    }
    Element.prototype.scrollIntoView = vi.fn()
    const { wrapper } = await setup(
      '![Plan](../../diagram.svg) ![Logo](../../logo.png) [![Link](../../diagram.svg)](https://x.example)',
      tree,
    )
    document.body.append(wrapper.element)
    await flushPromises()
    const [plan, logo, linked] = wrapper.findAll('img')
    const button = () => wrapper.find<HTMLElement>('[data-testid="copy-svg"]')
    const press = async (element: Element, shiftKey = false) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey,
        bubbles: true,
        cancelable: true,
      })
      element.dispatchEvent(event)
      await nextTick()
      return event.defaultPrevented
    }
    expect(plan!.attributes('tabindex')).toBe('0')
    expect(logo!.attributes('tabindex')).toBeUndefined()
    // the link takes the focus already
    expect(linked!.attributes('tabindex')).toBeUndefined()

    // jsdom takes the focus for the keyboard's only after a key, not after a click
    await press(document.body)
    plan!.element.focus()
    await nextTick()
    expect(button().exists()).toBe(true)
    // the pointer elsewhere does not take it away
    await wrapper.find('.markdown-preview-frame').trigger('mouseleave')
    expect(button().exists()).toBe(true)

    expect(await press(plan!.element)).toBe(true)
    expect(document.activeElement).toBe(button().element)
    expect(await press(button().element, true)).toBe(true)
    expect(document.activeElement).toBe(plan!.element)
    // on: the browser goes on from the image
    await press(plan!.element)
    expect(await press(button().element)).toBe(false)
    expect(document.activeElement).toBe(plan!.element)

    const link = wrapper.find<HTMLElement>('a').element
    link.focus()
    await nextTick()
    expect(button().exists()).toBe(true)
    link.blur()
    await nextTick()
    expect(button().exists()).toBe(false)
    wrapper.unmount()
  })

  it('navigates to linked pages inside the app', async () => {
    const { wrapper, router } = await setup('[Suppe](../Kürbissuppe.md)')
    await wrapper.find('a').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/document/d-suppe')
    wrapper.unmount()
  })

  it('goes to the page of a linked file, and shows the browser where links go', async () => {
    const open = vi.spyOn(window, 'open')
    const { wrapper, router } = await setup(
      '[Plan](Plan%20%28alt%29.pdf) [Suppe](../Kürbissuppe.md) [Web](https://example.com) [oben](#oben) [weg](fehlt.pdf)',
    )
    const links = wrapper.findAll('a')
    // the pages in the app, for the status bar, new tabs and the context menu
    expect(links.map((a) => a.attributes('href'))).toEqual([
      '/resource/r-plan',
      '/document/d-suppe',
      'https://example.com',
      '#oben',
      'fehlt.pdf',
    ])
    expect(links[0]!.attributes('data-wiki-href')).toBe('Plan%20%28alt%29.pdf')

    // a modifier: the browser opens it, not the app
    const ctrl = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })
    links[0]!.element.dispatchEvent(ctrl)
    expect(ctrl.defaultPrevented).toBe(false)
    expect(router.currentRoute.value.name).not.toBe('resource')

    await links[0]!.trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/resource/r-plan')
    // not the file itself
    expect(open).not.toHaveBeenCalled()
    open.mockRestore()
    wrapper.unmount()
  })

  it('goes to the page of a file from an image linked to it', async () => {
    const { wrapper, router } = await setup('[![Logo](../../logo.png)](../../logo.png)')
    expect(wrapper.find('a').attributes('href')).toBe('/resource/r-logo')
    await wrapper.find('img').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/resource/r-logo')
    wrapper.unmount()
  })

  it('gives a link back its target when it leaves the tree', async () => {
    let gone = false
    const { wrapper } = await setup('[Plan](Plan%20%28alt%29.pdf)', () => {
      const root = sampleTree()
      if (gone) root.subsections[0]!.subsections[0]!.resources = []
      return root
    })
    expect(wrapper.find('a').attributes('href')).toBe('/resource/r-plan')
    gone = true
    await useTreeStore().load()
    await flushPromises()
    expect(wrapper.find('a').attributes('href')).toBe('Plan%20%28alt%29.pdf')
    expect(wrapper.find('a').attributes('data-wiki-href')).toBeUndefined()
    wrapper.unmount()
  })

  it('opens external links in a new tab', async () => {
    const { wrapper } = await setup('[Web](https://example.com)')
    const link = wrapper.find('a')
    await link.trigger('click')
    expect(link.attributes('target')).toBe('_blank')
    wrapper.unmount()
  })
})
