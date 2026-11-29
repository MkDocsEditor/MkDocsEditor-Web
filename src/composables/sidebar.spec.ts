import { describe, expect, it } from 'vitest'
import { nextTick, ref } from 'vue'

import { sidebarShown, useSidebar } from './sidebar'
import type { SidebarChoice } from './sidebar'

describe('sidebarShown', () => {
  it('follows the width on auto', () => {
    expect(sidebarShown('auto', false, true)).toBe(true)
    expect(sidebarShown('auto', true, true)).toBe(false)
    expect(sidebarShown('auto', false, false)).toBe(false)
  })

  it('keeps an explicit choice on any width', () => {
    for (const narrow of [false, true]) {
      expect(sidebarShown('open', narrow, false)).toBe(true)
      expect(sidebarShown('closed', narrow, true)).toBe(false)
    }
  })
})

function setup(choice: SidebarChoice, narrow: boolean, openWhenWide = true) {
  const stored = ref<SidebarChoice>(choice)
  const width = ref(narrow)
  return { stored, width, ...useSidebar(stored, width, openWhenWide) }
}

describe('useSidebar', () => {
  it('opens and closes with the width until the user chooses', async () => {
    const { open, width, stored } = setup('auto', false)
    expect(open.value).toBe(true)
    width.value = true
    await nextTick()
    expect(open.value).toBe(false)
    width.value = false
    await nextTick()
    expect(open.value).toBe(true)
    expect(stored.value).toBe('auto')
  })

  it('keeps a sidebar closed by the user closed when the window gets wide', async () => {
    const { open, width, stored } = setup('auto', false)
    open.value = false
    expect(stored.value).toBe('closed')
    width.value = true
    await nextTick()
    width.value = false
    await nextTick()
    expect(open.value).toBe(false)
  })

  it('keeps a sidebar opened on a narrow window open on any width', async () => {
    const { open, width, stored } = setup('auto', true, false)
    open.value = true
    expect(stored.value).toBe('open')
    width.value = false
    await nextTick()
    expect(open.value).toBe(true)
    width.value = true
    await nextTick()
    expect(open.value).toBe(true)
  })

  it('does not change the choice for a write of what is shown already', () => {
    const { open, stored } = setup('auto', false)
    open.value = true
    expect(stored.value).toBe('auto')
  })

  it('does not cover the page on loading a narrow window, nor after a dismiss', async () => {
    const { open, width, dismiss, stored } = setup('open', true)
    expect(open.value).toBe(false)
    open.value = true
    expect(open.value).toBe(true)
    dismiss()
    expect(open.value).toBe(false)
    expect(stored.value).toBe('open')
    width.value = false
    await nextTick()
    expect(open.value).toBe(true)
  })

  it('ignores a dismiss on a wide window', () => {
    const { open, dismiss } = setup('open', false)
    dismiss()
    expect(open.value).toBe(true)
  })

  it('keeps each sidebar to its own choice', () => {
    const width = ref(false)
    const treeChoice = ref<SidebarChoice>('auto')
    const filesChoice = ref<SidebarChoice>('auto')
    const tree = useSidebar(treeChoice, width, true)
    const files = useSidebar(filesChoice, width, false)
    files.open.value = true
    expect(treeChoice.value).toBe('auto')
    tree.open.value = false
    expect(filesChoice.value).toBe('open')
    expect(files.open.value).toBe(true)
  })
})
