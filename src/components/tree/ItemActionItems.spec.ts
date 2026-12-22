import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { VList } from 'vuetify/components'

import type { TreeItem } from '@/api'
import { sampleTree } from '@/test/fixtures'
import { useAuthStore } from '@/stores/auth'
import { useItemActionsStore } from '@/stores/itemActions'
import { useLiveStore } from '@/stores/live'
import { mountWithPlugins } from '@/test/mount'

import ItemActionItems from './ItemActionItems.vue'

const download = vi.hoisted(() => vi.fn(() => Promise.resolve()))
vi.mock('@/composables/downloadResource', () => ({ downloadResource: download }))

/** `before` runs once the stores exist, before the menu is shown. */
async function menu(item: TreeItem, before?: () => void) {
  const InList = defineComponent({
    setup: () => {
      before?.()
      return () => h(VList, () => h(ItemActionItems, { item }))
    },
  })
  return (await mountWithPlugins(InList)).wrapper
}

describe('ItemActionItems', () => {
  it('downloads a file', async () => {
    const plan = sampleTree().subsections[0]!.subsections[0]!.resources[1]!
    const wrapper = await menu(plan)
    await wrapper.get('[data-testid="item-download"]').trigger('click')
    await flushPromises()
    expect(download).toHaveBeenCalledExactlyOnceWith(plan)
    wrapper.unmount()
  })

  it('has no download for pages and folders', async () => {
    const root = sampleTree()
    for (const item of [root.documents[0]!, root.subsections[0]!]) {
      const wrapper = await menu(item)
      expect(wrapper.find('[data-testid="item-rename"]').exists()).toBe(true)
      expect(wrapper.find('[data-testid="item-download"]').exists()).toBe(false)
      wrapper.unmount()
    }
  })

  it('does not offer to replace a file offline whose version is not here', async () => {
    const plan = sampleTree().subsections[0]!.subsections[0]!.resources[1]!
    const wrapper = await menu(plan, () => (useLiveStore().connectionLost = true))
    const entry = wrapper.get('[data-testid="item-replace"]')
    expect(entry.classes()).toContain('v-list-item--disabled')
    expect(entry.text()).toContain('Open the file once while online')
    wrapper.unmount()
  })

  const ADD_ITEMS = ['item-new-document', 'item-new-section', 'item-upload']

  it('adds pages, folders and files only to folders', async () => {
    const root = sampleTree()
    const folder = root.subsections[0]!
    let wrapper = await menu(folder)
    for (const id of ADD_ITEMS) expect(wrapper.find(`[data-testid="${id}"]`).exists()).toBe(true)
    const actions = useItemActionsStore()
    await wrapper.get('[data-testid="item-new-document"]').trigger('click')
    expect(actions.creating).toEqual({ kind: 'document', parent: folder })
    await wrapper.get('[data-testid="item-new-section"]').trigger('click')
    expect(actions.creating).toEqual({ kind: 'section', parent: folder })
    wrapper.unmount()

    for (const item of [root.documents[0]!, root.resources[0]!]) {
      wrapper = await menu(item)
      for (const id of ADD_ITEMS) expect(wrapper.find(`[data-testid="${id}"]`).exists()).toBe(false)
      wrapper.unmount()
    }
  })

  it('adds nothing for readers', async () => {
    localStorage.clear()
    const wrapper = await menu(sampleTree().subsections[0]!, () => {
      useAuthStore().user = { username: 'kid', role: 'reader' } as never
    })
    for (const id of ADD_ITEMS) expect(wrapper.find(`[data-testid="${id}"]`).exists()).toBe(false)
    expect(wrapper.find('[data-testid="item-rename"]').exists()).toBe(true)
    // printing only reads
    expect(wrapper.find('[data-testid="item-print-folder"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('prints folders, not pages or files', async () => {
    const root = sampleTree()
    const folder = root.subsections[0]!
    let wrapper = await menu(folder)
    await wrapper.get('[data-testid="item-print-folder"]').trigger('click')
    expect(useItemActionsStore().printingFolder).toEqual(folder)
    wrapper.unmount()
    for (const item of [root.documents[0]!, root.resources[0]!]) {
      wrapper = await menu(item)
      expect(wrapper.find('[data-testid="item-print-folder"]').exists()).toBe(false)
      wrapper.unmount()
    }
  })
})
