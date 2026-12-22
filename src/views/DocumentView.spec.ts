import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import { authorHighlight } from '@/composables/preferences'
import { useLocalPagesStore } from '@/stores/localPages'
import { useTreeStore } from '@/stores/tree'
import { memoryPageQueue, pageQueue, setPageQueue } from '@/sync/pageQueue'
import { currentOwner } from '@/sync/uploads'
import { createFakeSession } from '@/test/fakeSession'
import { createFetchMock, json } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'
import { rememberView } from '@/sync/viewMemory'
import { mountWithPlugins } from '@/test/mount'

const fakes: ReturnType<typeof createFakeSession>[] = []
/** The next session starts from an empty stored copy and still waits for the server. */
let staleCopy = false
vi.mock('@/sync', () => ({
  createDocumentSession: () => {
    const fake = createFakeSession(staleCopy ? '' : '# Apfelkuchen\n\nLecker.')
    if (staleCopy) fake.status.value = { ...fake.status.value, connection: 'connecting' }
    fakes.push(fake)
    return fake.session
  },
}))

type PrintPage = (options: unknown) => Promise<{ missingImages: string[]; printed?: boolean }>
const printPage = vi.fn<PrintPage>(async () => ({ missingImages: [] }))
vi.mock('@/services/printPage', () => ({ printPage }))

const { default: DocumentView } = await import('./DocumentView.vue')

async function setup(initialPath?: string) {
  localStorage.setItem('mkdocseditor.documentMode', JSON.stringify('split'))
  const mock = createFetchMock({ 'GET /section/': () => json(sampleTree()) })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  const result = await mountWithPlugins(DocumentView, { props: { id: 'd-apfel' }, initialPath })
  await useTreeStore().load()
  await flushPromises()
  return result
}

describe('DocumentView', () => {
  afterEach(() => {
    localStorage.clear()
    fakes.length = 0
    staleCopy = false
  })

  it('selects a linked line in the text of the server, not in an older stored copy', async () => {
    staleCopy = true
    const { wrapper, router } = await setup('/document/d-apfel?line=3')
    const view = () => wrapper.findComponent({ name: 'MarkdownEditor' }).vm.getView()!
    const selected = () => {
      const { from, to } = view().state.selection.main
      return view().state.sliceDoc(from, to)
    }
    await vi.waitFor(() => expect(view()).toBeTruthy())
    // the server takes a while
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(router.currentRoute.value.query.line).toBe('3')
    expect(selected()).toBe('')

    const fake = fakes[0]!
    fake.remote([{ from: 0, to: 0, insert: 'Eins\n\nDrei ist hier\n' }])
    fake.status.value = { ...fake.status.value, connection: 'online' }
    await vi.waitFor(() => expect(selected()).toBe('Drei ist hier'))
    await vi.waitFor(() => expect(router.currentRoute.value.query.line).toBeUndefined())
    wrapper.unmount()
  })

  it('goes to the new id of a page that was created again', async () => {
    setPageQueue(memoryPageQueue())
    const { wrapper, router } = await setup('/document/d-apfel')
    await pageQueue().put({
      reservationId: 'neu',
      formerIds: ['d-apfel'],
      type: 'document',
      path: 'Apfelkuchen.md',
      owner: currentOwner(),
      state: 'staged',
      createdAt: 1,
      updatedAt: 1,
    })
    await useLocalPagesStore().refresh()
    await vi.waitFor(() => expect(router.currentRoute.value.params.id).toBe('neu'))
    wrapper.unmount()
    setPageQueue(null)
  })

  it('opens where it was left on this device, fitted into a changed text', async () => {
    const first = await setup()
    const view = (wrapper: typeof first.wrapper) =>
      wrapper.findComponent({ name: 'MarkdownEditor' }).vm.getView()!
    await vi.waitFor(() => expect(view(first.wrapper)).toBeTruthy())
    view(first.wrapper).dispatch({ selection: { anchor: 2, head: 13 } })
    first.wrapper.unmount()

    const second = await setup()
    await vi.waitFor(() => {
      const { from, to } = view(second.wrapper).state.selection.main
      expect(view(second.wrapper).state.sliceDoc(from, to)).toBe('Apfelkuchen')
    })
    second.wrapper.unmount()

    // the text got shorter since
    rememberView('d-apfel', { selection: [{ anchor: 5, head: 500 }], main: 0, length: 600 })
    const third = await setup()
    await vi.waitFor(() =>
      expect(view(third.wrapper).state.selection.main).toMatchObject({ from: 5, to: 22 }),
    )
    third.wrapper.unmount()
  })

  it('opens at a linked line instead of where it was left', async () => {
    rememberView('d-apfel', { selection: [{ anchor: 2, head: 13 }], main: 0, length: 22 })
    const { wrapper } = await setup('/document/d-apfel?line=3')
    const view = () => wrapper.findComponent({ name: 'MarkdownEditor' }).vm.getView()!
    await vi.waitFor(() => {
      const { from, to } = view().state.selection.main
      expect(view().state.sliceDoc(from, to)).toBe('Lecker.')
    })
    wrapper.unmount()
  })

  it('shows strip and marker by default and remembers the chosen highlight mode', async () => {
    const first = await setup()
    const mode = (wrapper: typeof first.wrapper) =>
      wrapper.findComponent({ name: 'MarkdownEditor' }).props('authorHighlight')
    expect(mode(first.wrapper)).toBe('marker')
    first.wrapper.unmount()

    // the same setting as under Settings > Editor, kept in this browser
    authorHighlight.value = 'strip'
    const second = await setup()
    expect(mode(second.wrapper)).toBe('strip')
    expect(localStorage.getItem('mkdocseditor.authorHighlight')).toBe('"strip"')
    authorHighlight.value = 'marker'
    second.wrapper.unmount()
  })

  it('shows editor and preview of the session text and follows remote edits', async () => {
    const { wrapper } = await setup()
    expect(wrapper.find('[data-testid="document-title"]').text()).toBe('Apfelkuchen')
    expect(wrapper.find('.cm-content').text()).toContain('Lecker.')
    await vi.waitFor(() =>
      expect(wrapper.find('[data-testid="markdown-preview"] h2').text()).toBe('Apfelkuchen¶'),
    )

    fakes[0]!.remote([{ from: 22, to: 22, insert: ' Sehr!' }])
    await flushPromises()
    expect(wrapper.find('.cm-content').text()).toContain('Lecker. Sehr!')
    await vi.waitFor(() =>
      expect(wrapper.find('[data-testid="markdown-preview"]').text()).toContain('Sehr!'),
    )
    wrapper.unmount()
  })

  it('lists online users once per username and shows the connection state', async () => {
    const { wrapper } = await setup()
    const peer = { username: 'anna', displayName: 'Anna Muster', color: '#1971c2', selections: [] }
    ;(fakes[0]!.session.peers as { value: unknown }).value = [
      { ...peer, clientId: 'c1' },
      { ...peer, clientId: 'c2' },
    ]
    await flushPromises()
    expect(wrapper.findAll('[data-testid="online-users"] .v-avatar')).toHaveLength(1)
    expect(wrapper.find('[data-testid="online-users"]').text()).toBe('AM')
    expect(wrapper.find('[data-testid="connection-state"]').attributes('title')).toBe('Saved')
    wrapper.unmount()
  })

  it('prints the page from the menu, unsynced text and header included', async () => {
    printPage.mockClear()
    const { wrapper } = await setup()
    await wrapper.find('[aria-label="More"]').trigger('click')
    await flushPromises()
    ;(document.querySelector('[data-testid="print-document"]') as HTMLElement).click()
    await vi.waitFor(() => expect(printPage).toHaveBeenCalledTimes(1))
    const options = (printPage.mock.calls[0] as unknown[])[0] as {
      text: string
      title: string
      pagePath: string
      header: { title: string; path: string; changed: string }
    }
    expect(options.text).toBe('# Apfelkuchen\n\nLecker.')
    expect(options.title).toBe('Apfelkuchen')
    expect(options.header.title).toBe('Apfelkuchen')
    expect(options.header.path).toBe(options.pagePath)
    expect(options.pagePath).toMatch(/Apfelkuchen\.md$/)
    wrapper.unmount()
  })

  /** A Ctrl/Cmd+P on the page; whether the view took it from the browser. */
  function pressP(keys: KeyboardEventInit, target: EventTarget = window): boolean {
    const event = new KeyboardEvent('keydown', {
      key: 'p',
      code: 'KeyP',
      cancelable: true,
      bubbles: true,
      ...keys,
    })
    target.dispatchEvent(event)
    return event.defaultPrevented
  }

  function setPlatform(platform: string): void {
    Object.defineProperty(navigator, 'platform', { value: platform, configurable: true })
  }

  it('prints the page with Ctrl+P instead of the browser printing the app', async () => {
    setPlatform('Linux x86_64')
    printPage.mockClear()
    const { wrapper } = await setup()
    // the browser's, or another shortcut
    expect(pressP({ metaKey: true })).toBe(false)
    expect(pressP({ ctrlKey: true, shiftKey: true })).toBe(false)
    expect(printPage).not.toHaveBeenCalled()
    // Dvorak: P is where QWERTY has R, and Ctrl+L (on the key of P) is no print
    expect(pressP({ ctrlKey: true, key: 'l', code: 'KeyP' })).toBe(false)
    expect(pressP({ ctrlKey: true, key: 'p', code: 'KeyR' })).toBe(true)
    await vi.waitFor(() => expect(printPage).toHaveBeenCalledTimes(1))
    // a layout without Latin letters: the key of P
    expect(pressP({ ctrlKey: true, key: 'з' })).toBe(true)
    await vi.waitFor(() => expect(printPage).toHaveBeenCalledTimes(2))
    wrapper.unmount()

    // outside the document view, Ctrl+P is the browser's again
    expect(pressP({ ctrlKey: true })).toBe(false)
  })

  it('prints with ⌘P on a Mac, where Ctrl+P is a key of the editor', async () => {
    setPlatform('MacIntel')
    printPage.mockClear()
    const { wrapper } = await setup()
    try {
      // Ctrl+P moves the cursor up on a Mac: left to the editor
      expect(pressP({ ctrlKey: true })).toBe(false)
      // a key the editor (or anything else) took is not printed
      const taker = document.createElement('div')
      taker.addEventListener('keydown', (event) => event.preventDefault())
      document.body.append(taker)
      pressP({ metaKey: true }, taker)
      taker.remove()
      await flushPromises()
      expect(printPage).not.toHaveBeenCalled()
      expect(pressP({ metaKey: true })).toBe(true)
      await vi.waitFor(() => expect(printPage).toHaveBeenCalledTimes(1))
    } finally {
      wrapper.unmount()
      setPlatform('Linux x86_64')
    }
  })

  it('leaves Ctrl+P to the browser while a dialog is open', async () => {
    setPlatform('Linux x86_64')
    printPage.mockClear()
    const { wrapper } = await setup()
    const dialog = document.createElement('div')
    dialog.className = 'v-overlay v-overlay--active v-dialog'
    document.body.append(dialog)
    expect(pressP({ ctrlKey: true })).toBe(false)
    dialog.remove()
    await flushPromises()
    expect(printPage).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('takes the print frame away when the page is left after printing', async () => {
    // like printPage: the frame stays after print() until the dialog is closed or the signal
    printPage.mockImplementationOnce(async (options: unknown) => {
      const frame = document.createElement('iframe')
      frame.dataset.testid = 'print-frame'
      document.body.append(frame)
      ;(options as { signal: AbortSignal }).signal.addEventListener('abort', () => frame.remove())
      return { missingImages: [], printed: true }
    })
    const { wrapper } = await setup()
    await wrapper.find('[aria-label="More"]').trigger('click')
    await flushPromises()
    ;(document.querySelector('[data-testid="print-document"]') as HTMLElement).click()
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="print-frame"]')).not.toBeNull(),
    )
    await flushPromises()
    wrapper.unmount()
    expect(document.querySelector('[data-testid="print-frame"]')).toBeNull()
  })

  it('names at most five missing images', async () => {
    const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G']
    printPage.mockImplementationOnce(async (options: unknown) => {
      const ask = (options as { confirmMissing(names: string[]): Promise<boolean> }).confirmMissing
      await ask(names)
      return { missingImages: names }
    })
    const { wrapper } = await setup()
    await wrapper.find('[aria-label="More"]').trigger('click')
    await flushPromises()
    ;(document.querySelector('[data-testid="print-document"]') as HTMLElement).click()
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(
        '7 images could not be loaded: "A", "B", "C", "D", "E" and 2 more.',
      ),
    )
    wrapper.unmount()
  })

  it('asks whether to print when images could not be loaded', async () => {
    const answers: boolean[] = []
    printPage.mockImplementationOnce(async (options: unknown) => {
      const ask = (options as { confirmMissing(names: string[]): Promise<boolean> }).confirmMissing
      answers.push(await ask(['Plan', 'Garden']))
      return { missingImages: ['Plan', 'Garden'] }
    })
    const { wrapper } = await setup()
    await wrapper.find('[aria-label="More"]').trigger('click')
    await flushPromises()
    ;(document.querySelector('[data-testid="print-document"]') as HTMLElement).click()
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('2 images could not be loaded: "Plan", "Garden"'),
    )
    ;(document.querySelector('[data-testid="confirm-button"]') as HTMLElement).click()
    await vi.waitFor(() => expect(answers).toEqual([true]))
    wrapper.unmount()
  })

  it('copies what an agent needs to find the page', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const { wrapper } = await setup()
    await wrapper.find('[aria-label="More"]').trigger('click')
    await flushPromises()
    ;(document.querySelector('[data-testid="copy-for-agent"]') as HTMLElement).click()
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith(
      expect.stringMatching(/^Wiki page “Apfelkuchen” \(.+\.md\), document id d-apfel$/),
    )
    wrapper.unmount()
  })

  it('shows an agent with a robot, and not to follow', async () => {
    const { wrapper } = await setup()
    const anna = { username: 'anna', displayName: 'Anna Muster', color: '#1971c2', selections: [] }
    ;(fakes[0]!.session.peers as { value: unknown }).value = [
      { ...anna, clientId: 'c1', instanceId: 'tab' },
      {
        ...anna,
        clientId: 'c2',
        instanceId: 'bot',
        agent: { tokenId: 't1', name: 'Claude Code on Linux' },
      },
    ]
    await flushPromises()
    const agent = wrapper.find('[data-testid="online-agent"]')
    expect(agent.attributes('aria-label')).toBe(
      'Claude Code on Linux (agent of Anna Muster) is here',
    )
    expect(agent.element.tagName).not.toBe('BUTTON')
    expect(wrapper.findAll('[data-testid="online-user"]')).toHaveLength(1)
    wrapper.unmount()
  })

  it('formats with the toolbar', async () => {
    const { wrapper } = await setup()
    await vi.waitFor(() =>
      expect(wrapper.find('[data-testid="format-toolbar"]').exists()).toBe(true),
    )
    await wrapper.find('[data-testid="format-heading"]').trigger('click')
    await flushPromises()
    ;(document.querySelector('[data-testid="format-heading-2"]') as HTMLElement).click()
    expect(fakes[0]!.session.getText()).toBe('## Apfelkuchen\n\nLecker.')
    wrapper.unmount()
  })

  it('inserts a link from the picker in place of the selection', async () => {
    const { wrapper } = await setup()
    await vi.waitFor(() =>
      expect(wrapper.find('[data-testid="format-toolbar"]').exists()).toBe(true),
    )
    const view = (
      wrapper.findComponent({ name: 'DocumentView' }).vm as unknown as {
        editorView: () => import('@codemirror/view').EditorView
      }
    ).editorView()
    view.dispatch({ selection: { anchor: 15, head: 22 } })
    await wrapper.find('[data-testid="format-link"]').trigger('click')
    await flushPromises()
    const text = document.querySelector('[data-testid="link-text"] input') as HTMLInputElement
    expect(text.value).toBe('Lecker.')
    ;(document.querySelector('[data-testid="link-tab-web"]') as HTMLElement).click()
    await flushPromises()
    const url = document.querySelector('[data-testid="link-url"] input') as HTMLInputElement
    url.value = 'https://example.com'
    url.dispatchEvent(new Event('input'))
    await flushPromises()
    ;(document.querySelector('[data-testid="link-insert-web"]') as HTMLElement).click()
    await flushPromises()
    expect(fakes[0]!.session.getText()).toBe('# Apfelkuchen\n\n[Lecker.](https://example.com)')
    wrapper.unmount()
  })

  it('closes the session when leaving', async () => {
    const { wrapper } = await setup()
    const close = vi.spyOn(fakes[0]!.session, 'close')
    wrapper.unmount()
    expect(close).toHaveBeenCalled()
  })
})
