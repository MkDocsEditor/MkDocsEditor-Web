import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'

import { useSyntaxHighlights } from './syntaxHighlights'

const loads = vi.hoisted(() => ({ fail: true }))
vi.mock('@/editor/syntaxSpans', () => {
  if (loads.fail) throw new Error('offline')
  return { syntaxSpans: (text: string) => [{ from: 0, to: text.length, classes: 'x' }] }
})

afterEach(() => vi.restoreAllMocks())

describe('useSyntaxHighlights', () => {
  it('loads the highlighter again after a failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const pages = ref([{ id: 'a', text: 'one' }])
    let spansOf!: ReturnType<typeof useSyntaxHighlights>['spansOf']
    const wrapper = mount(
      defineComponent(() => {
        ;({ spansOf } = useSyntaxHighlights(() => pages.value))
        return () => h('div')
      }),
    )
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce())
    expect(spansOf('a', 'one')).toBeUndefined()
    loads.fail = false
    pages.value = [{ id: 'b', text: 'two' }]
    await flushPromises()
    await vi.waitFor(() => expect(spansOf('b', 'two')).toEqual([{ from: 0, to: 3, classes: 'x' }]))
    wrapper.unmount()
  })
})
