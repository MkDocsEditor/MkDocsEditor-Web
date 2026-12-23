import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import {
  cleanUpPages,
  createLocalFolder,
  createLocalPage,
  localPageText,
  stagedPages,
} from '@/sync/localPages'
import { accountStore, getOfflineStore } from '@/sync/offlineStore'
import { memoryPageQueue, pageQueue, setPageQueue } from '@/sync/pageQueue'
import { memoryUploadQueue, setUploadQueue, uploadQueue } from '@/sync/uploadQueue'
import { currentOwner } from '@/sync/uploads'
import { createFetchMock, json } from '@/test/fetchMock'

import { useAuthStore } from './auth'
import { useForeignItemsStore } from './foreignItems'
import { useLocalPagesStore } from './localPages'
import { useUploadsStore } from './uploads'

const signIn = (id: string) => {
  useAuthStore().user = { id, username: id, displayName: id, role: 'editor', color: '#123456' }
}

describe('what other accounts left in this browser', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    setPageQueue(memoryPageQueue())
    setUploadQueue(memoryUploadQueue())
    const mock = createFetchMock({ 'GET /reservations/': () => json([]) })
    setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  })
  afterEach(() => {
    setPageQueue(null)
    setUploadQueue(null)
  })

  it('counts pages, folders and files together, and discards them with their text', async () => {
    // an id that needs escaping in storage keys
    signIn('anna:1')
    const page = await createLocalPage('Garten/Beete.md')
    await createLocalFolder('Garten/Neu')
    const refused = await createLocalPage('Garten/Alt.md')
    await pageQueue().patch(refused.reservationId, { state: 'rejected', reason: 'invalid-name' })
    // of the same account on another server of this app
    const elsewhere = await createLocalPage('Garten/Anderswo.md')
    await pageQueue().patch(elsewhere.reservationId, {
      owner: { ...currentOwner(), server: 'http://other' },
    })
    // the server has this one
    const done = await createLocalPage('Garten/Da.md')
    await pageQueue().patch(done.reservationId, { state: 'done', finalId: done.reservationId })
    await uploadQueue().put({
      reservationId: 'r-anna',
      type: 'resource',
      path: 'x.png',
      sha256: 'abc',
      size: 1,
      mimeType: 'image/png',
      mode: 'create',
      documents: [],
      owner: currentOwner(),
      state: 'staged',
      createdAt: 1,
      updatedAt: 1,
    })
    const own = accountStore(getOfflineStore(), 'anna:1')
    expect(await own.get(page.reservationId)).toBeTruthy()

    signIn('ben')
    const mine = await createLocalPage('Garten/Meine.md')
    const foreign = useForeignItemsStore()
    await useLocalPagesStore().refresh()
    await useUploadsStore().refresh()
    expect(useLocalPagesStore().records.map((r) => r.path)).toEqual(['Garten/Meine.md'])
    expect(foreign.text).toBe(
      '2 pages, 1 folder and 1 file of another account are waiting in this browser.',
    )

    await foreign.discard()
    expect(foreign.text).toBe('')
    expect((await pageQueue().all()).map((r) => r.path).sort()).toEqual([
      'Garten/Anderswo.md',
      'Garten/Da.md',
      'Garten/Meine.md',
    ])
    expect(await own.get(page.reservationId)).toBeUndefined()
    expect(await own.get(refused.reservationId)).toBeUndefined()
    expect(await own.get(done.reservationId)).toBeTruthy()
    expect(await localPageText(mine.reservationId)).toContain('title: Meine')
  })

  it('does not bring a page back when the browser stops in the middle of the discard', async () => {
    signIn('anna')
    const page = await createLocalPage('Garten/Beete.md')
    signIn('ben')
    const foreign = useForeignItemsStore()
    await useLocalPagesStore().refresh()
    // the text is gone, the record is not
    const remove = vi.spyOn(pageQueue(), 'remove').mockRejectedValueOnce(new Error('stopped'))
    await expect(foreign.discard()).rejects.toThrow('stopped')
    remove.mockRestore()

    signIn('anna')
    expect(await stagedPages()).toEqual([])
    await cleanUpPages()
    expect(await pageQueue().get(page.reservationId)).toBeUndefined()
  })

  it('keeps a page that its account registered in another tab since it was counted', async () => {
    signIn('anna')
    const page = await createLocalPage('Garten/Beete.md')
    signIn('ben')
    const foreign = useForeignItemsStore()
    await useLocalPagesStore().refresh()
    expect(foreign.count).toBe(1)
    await pageQueue().patch(page.reservationId, { state: 'done', finalId: page.reservationId })
    await foreign.discard()
    expect(foreign.count).toBe(0)
    expect(await pageQueue().get(page.reservationId)).toBeTruthy()
    expect(await accountStore(getOfflineStore(), 'anna').get(page.reservationId)).toBeTruthy()
  })
})
