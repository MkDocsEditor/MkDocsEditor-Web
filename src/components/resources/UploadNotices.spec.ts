import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import { useUploadsStore } from '@/stores/uploads'
import { uploadQueue } from '@/sync/uploadQueue'
import { currentOwner } from '@/sync/uploads'
import { createFetchMock } from '@/test/fetchMock'
import { mountWithPlugins } from '@/test/mount'

import UploadNotices from './UploadNotices.vue'

async function rejected(reservationId: string, reason: string) {
  const now = Date.now()
  await uploadQueue().put({
    reservationId,
    type: 'resource',
    path: `Kitchen/${reservationId}.jpg`,
    sha256: 'abc',
    size: 3,
    mimeType: 'image/jpeg',
    mode: 'create',
    documents: [],
    owner: currentOwner(),
    state: 'rejected',
    reason,
    createdAt: now,
    updatedAt: now,
  })
}

describe('UploadNotices', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('tells of refused files, offers what fits, and closes a notice', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: createFetchMock({}).fetchFn }))
    await rejected('quota', 'quota')
    await rejected('verwaist', 'page-deleted')
    const { wrapper } = await mountWithPlugins(UploadNotices, { pinia })
    await useUploadsStore().refresh()
    await flushPromises()
    const notices = wrapper.findAll('[data-testid="upload-notice"]')
    expect(notices.map((n) => n.text())).toEqual([
      expect.stringContaining(
        '“quota.jpg” could not be uploaded: too many files waiting to upload.',
      ),
      expect.stringContaining('No page uses “verwaist.jpg” any more.'),
    ])
    expect(notices[0]!.find('[data-testid="upload-notice-retry"]').exists()).toBe(true)
    expect(notices[1]!.find('[data-testid="upload-notice-retry"]').exists()).toBe(false)
    expect(notices[1]!.find('[data-testid="upload-notice-discard"]').text()).toBe('Discard…')

    await notices[0]!.find('[data-testid="upload-notice-close"]').trigger('click')
    await vi.waitFor(() => expect(wrapper.findAll('[data-testid="upload-notice"]')).toHaveLength(1))
    // the file stays, listed as failed
    expect(useUploadsStore().records.map((r) => r.reservationId)).toEqual(['quota', 'verwaist'])
    wrapper.unmount()
  })

  it('offers to try again when another page links to a file whose own page is gone', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: createFetchMock({}).fetchFn }))
    await rejected('verlinkt', 'page-deleted')
    await uploadQueue().patch('verlinkt', { linked: [{ id: 'd-2', actorId: 'b-2' }] })
    const { wrapper } = await mountWithPlugins(UploadNotices, { pinia })
    await useUploadsStore().refresh()
    await flushPromises()
    const notice = wrapper
      .findAll('[data-testid="upload-notice"]')
      .find((n) => n.text().includes('verlinkt.jpg'))!
    expect(notice.text()).toContain('is gone, but another page links to it.')
    expect(notice.find('[data-testid="upload-notice-retry"]').exists()).toBe(true)
    wrapper.unmount()
  })
})
