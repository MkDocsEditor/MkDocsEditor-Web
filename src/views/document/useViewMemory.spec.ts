import { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'

import type { ScrollAnchor } from '@/markdown/sourceLines'
import { rememberView } from '@/sync/viewMemory'

import { useViewMemory } from './useViewMemory'

const TEXT = 'Zeile\n'.repeat(300)

/** A page that opens in `mode`; the editor's view is there and ready at once. */
function open(mode: 'edit' | 'preview' | 'split') {
  const shown = ref(mode)
  const panes = document.body.appendChild(document.createElement('div'))
  const dispatch = vi.fn()
  const view = { state: EditorState.create({ doc: TEXT }), dispatch } as unknown as EditorView
  const scrollEditor = vi.fn<(anchor: ScrollAnchor) => void>()
  const scrollPreview = vi.fn<(anchor: ScrollAnchor) => void>()
  const scope = effectScope()
  scope.run(() =>
    useViewMemory({
      id: () => 'd-lang',
      view: () => view,
      text: () => TEXT,
      ready: () => true,
      editorShown: () => shown.value !== 'preview',
      previewShown: () => shown.value !== 'edit',
      previewFollows: () => false,
      scrollEditor,
      scrollPreview,
      panes: () => panes,
    }),
  )
  return { shown, panes, dispatch, scrollEditor, scrollPreview, stop: () => scope.stop() }
}

describe('useViewMemory', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    rememberView('d-lang', {
      selection: [{ anchor: 1200, head: 1200 }],
      main: 0,
      editor: { line: 190, at: 0.4 },
      preview: { line: 150, at: 0.2 },
      length: TEXT.length,
    })
  })
  afterEach(() => {
    localStorage.clear()
    document.body.innerHTML = ''
  })

  it('restores the selection and the place of each pane on screen', async () => {
    const page = open('split')
    await nextTick()
    expect(page.dispatch).toHaveBeenCalledOnce()
    expect(page.scrollEditor).toHaveBeenCalledWith({ line: 190, at: 0.4 })
    expect(page.scrollPreview).toHaveBeenCalledWith({ line: 150, at: 0.2 })
    page.stop()
  })

  it('takes the editor to its place when it shows after the page opened as preview', async () => {
    const page = open('preview')
    await nextTick()
    expect(page.dispatch).toHaveBeenCalledOnce()
    expect(page.scrollEditor).not.toHaveBeenCalled()
    page.shown.value = 'edit'
    await nextTick()
    // once only
    page.shown.value = 'preview'
    await nextTick()
    page.shown.value = 'edit'
    await nextTick()
    expect(page.scrollEditor).toHaveBeenCalledExactlyOnceWith({ line: 190, at: 0.4 })
    page.stop()
  })

  it('leaves the editor where the user put the page meanwhile', async () => {
    const page = open('preview')
    await nextTick()
    page.panes.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
    page.shown.value = 'edit'
    await nextTick()
    expect(page.scrollEditor).not.toHaveBeenCalled()
    page.stop()
  })
})
