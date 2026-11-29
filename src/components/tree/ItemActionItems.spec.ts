import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { VList } from 'vuetify/components'

import type { TreeItem } from '@/api'
import { sampleTree } from '@/test/fixtures'
import { mountWithPlugins } from '@/test/mount'

import ItemActionItems from './ItemActionItems.vue'

const download = vi.hoisted(() => vi.fn(() => Promise.resolve()))
vi.mock('@/composables/downloadResource', () => ({ downloadResource: download }))

async function menu(item: TreeItem) {
  const InList = defineComponent({
    setup: () => () => h(VList, () => h(ItemActionItems, { item })),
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
})
