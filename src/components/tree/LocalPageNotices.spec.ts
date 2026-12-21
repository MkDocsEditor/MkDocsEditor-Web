import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useLocalPagesStore } from '@/stores/localPages'
import { downloadText } from '@/services/clipboard'
import { createLocalPage } from '@/sync/localPages'
import { memoryPageQueue, pageQueue, setPageQueue } from '@/sync/pageQueue'
import { mountWithPlugins } from '@/test/mount'

import LocalPageNotices from './LocalPageNotices.vue'

vi.mock('@/services/clipboard', () => ({ downloadText: vi.fn() }))

describe('LocalPageNotices', () => {
  beforeEach(() => setPageQueue(memoryPageQueue()))
  afterEach(() => setPageQueue(null))

  it('tells of text the server never takes, and saves it as a file', async () => {
    const { wrapper } = await mountWithPlugins(LocalPageNotices)
    const { reservationId: id } = await createLocalPage('Garten/Beete.md')
    await pageQueue().patch(id, {
      state: 'done',
      epoch: 'e',
      finalPath: 'Garten/Beete-2.md',
      dismissed: true,
      applied: true,
      unsent: true,
      stuck: 'read-only',
    })
    const store = useLocalPagesStore()
    await store.refresh()
    await flushPromises()
    const notice = () => wrapper.find('[data-testid="stuck-page-notice"]')
    expect(notice().text()).toContain('“Beete-2”')
    expect(notice().text()).toContain('you can only read this page now')
    await wrapper.find('[data-testid="stuck-page-notice-save"]').trigger('click')
    await vi.waitFor(() =>
      expect(downloadText).toHaveBeenCalledWith('Beete-2.md', expect.stringContaining('Beete')),
    )

    await store.closeStuck(id)
    await flushPromises()
    expect(notice().exists()).toBe(false)
    // it stays marked
    expect(store.incomplete.has(id)).toBe(true)
    await store.sendStuck(id)
    expect((await pageQueue().get(id))!.stuck).toBeUndefined()
    wrapper.unmount()
  })
})
