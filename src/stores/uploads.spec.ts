import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { ResourceModel } from '@/api'
import { useNotifyStore } from '@/stores/notify'
import { useTreeStore } from '@/stores/tree'
import { uploadQueue } from '@/sync/uploadQueue'
import { currentOwner } from '@/sync/uploads'
import { createFetchMock, json, reservationsRoute } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'

import { useUploadsStore } from './uploads'

const done: ResourceModel = {
  type: 'resource',
  id: 'r-final',
  name: 'neu.png',
  path: 'Rezepte/Kuchen/neu.png',
  filesize: 3,
  modtime: '2026-12-21T10:00:00Z',
}

function backend(routes = {}) {
  const reservations = reservationsRoute()
  const mock = createFetchMock({
    'GET /section/': () => json(sampleTree()),
    ...reservations.routes,
    'PUT /reservations/r-1/content/': () => json(done, 201),
    ...routes,
  })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  return { mock, items: reservations.items }
}

const png = (name = 'neu.png', size = 3) =>
  new File([new Uint8Array(size)], name, { type: 'image/png' })

describe('uploads store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('r-1-0000-0000-0000-000000000000')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('shows a file in its folder at once and drops it once the server has it', async () => {
    const { mock, items } = backend({
      'PUT /reservations/r-1-0000-0000-0000-000000000000/content/': () => json(done, 201),
    })
    const tree = useTreeStore()
    await tree.load()
    const uploads = useUploadsStore()
    uploads.start()
    await flushPromises()
    const [created] = await uploads.stage('s-kuchen', [png()])
    expect(created).toMatchObject({
      id: 'staged:r-1-0000-0000-0000-000000000000',
      path: 'Rezepte/Kuchen/neu.png',
      pending: { state: 'staged' },
    })
    expect(tree.resolve('s-kuchen', 'neu.png')?.id).toBe(created!.id)
    await uploads.run()
    await flushPromises()
    expect(items.map((i) => i.path)).toEqual(['Rezepte/Kuchen/neu.png'])
    expect(uploads.records).toEqual([])
    expect(await uploadQueue().all()).toEqual([])
    // the tree is loaded again to get the server's file
    expect(mock.requests.filter((r) => r.url.endsWith('/section/'))).toHaveLength(2)
  })

  it('refuses files above the limit of the server', async () => {
    backend({ 'GET /server-info/': () => json({ maxUploadBytes: 2 }) })
    await useTreeStore().load()
    const notify = useNotifyStore()
    const error = vi.spyOn(notify, 'error')
    expect(await useUploadsStore().stage('s-kuchen', [png('gross.png', 3)])).toEqual([])
    expect(error).toHaveBeenCalledOnce()
    expect(await uploadQueue().all()).toEqual([])
  })

  it('takes a free name for a second file of the same name', async () => {
    backend({ 'POST /reservations/': () => Promise.reject(new TypeError('offline')) })
    await useTreeStore().load()
    const ids = ['a', 'b'].map((c) => `${c}0000000-0000-0000-0000-000000000000`)
    vi.mocked(crypto.randomUUID)
      .mockReturnValueOnce(ids[0] as `${string}-${string}-${string}-${string}-${string}`)
      .mockReturnValueOnce(ids[1] as `${string}-${string}-${string}-${string}-${string}`)
    const created = await useUploadsStore().stage('s-kuchen', [png('apfel.png'), png('apfel.png')])
    // the tree has apfel.png already
    expect(created.map((c) => c.name)).toEqual(['apfel (2).png', 'apfel (3).png'])
  })

  it('counts the files of other accounts and discards them', async () => {
    backend()
    const now = Date.now()
    await uploadQueue().put({
      reservationId: 'r-other',
      type: 'resource',
      path: 'x.png',
      sha256: 'abc',
      size: 1,
      mimeType: 'image/png',
      mode: 'create',
      documents: [],
      owner: { ...currentOwner(), account: 'anna' },
      state: 'staged',
      createdAt: now,
      updatedAt: now,
    })
    const uploads = useUploadsStore()
    await uploads.refresh()
    expect(uploads.records).toEqual([])
    expect(uploads.foreignText).toBe('1 file of another account is waiting in this browser.')
    await uploads.discardForeign()
    expect(uploads.foreignText).toBe('')
    expect(await uploadQueue().all()).toEqual([])
  })

  it('refuses an empty file with a message', async () => {
    backend()
    await useTreeStore().load()
    const error = vi.spyOn(useNotifyStore(), 'error')
    expect(await useUploadsStore().stage('s-kuchen', [png('leer.png', 0)])).toEqual([])
    expect(error).toHaveBeenCalledWith(expect.any(Error), 'Empty file')
    expect(await uploadQueue().all()).toEqual([])
  })

  it('takes the last known limit offline', async () => {
    backend({ 'GET /server-info/': () => json({ maxUploadBytes: 2 }) })
    await useTreeStore().load()
    await useUploadsStore().stage('s-kuchen', [png('gross.png', 3)])
    setActivePinia(createPinia())
    backend({ 'GET /server-info/': () => Promise.reject(new TypeError('offline')) })
    await useTreeStore().load()
    const error = vi.spyOn(useNotifyStore(), 'error')
    expect(await useUploadsStore().stage('s-kuchen', [png('gross.png', 3)])).toEqual([])
    expect(error).toHaveBeenCalledWith(expect.any(Error), 'File too large')
  })

  it('tells once that the server refused the registration of the new files', async () => {
    backend({ 'POST /reservations/': () => json({ message: 'items[0]: invalid' }, 400) })
    await useTreeStore().load()
    const error = vi.spyOn(useNotifyStore(), 'error')
    const uploads = useUploadsStore()
    await uploads.stage('s-kuchen', [png()])
    await vi.waitFor(() =>
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'items[0]: invalid' }),
        'The server did not take the new files',
      ),
    )
    await uploads.run()
    expect(error).toHaveBeenCalledOnce()
    expect(uploads.records.map((r) => r.state)).toEqual(['staged'])
  })

  it('counts files for other servers apart and keeps them out of Discard', async () => {
    backend()
    const now = Date.now()
    const record = {
      type: 'resource' as const,
      path: 'x.png',
      sha256: 'abc',
      size: 1,
      mimeType: 'image/png',
      mode: 'create' as const,
      documents: [],
      state: 'staged' as const,
      createdAt: now,
      updatedAt: now,
    }
    await uploadQueue().put({
      ...record,
      reservationId: 'r-elsewhere',
      owner: { server: 'https://elsewhere.example', account: '' },
    })
    await uploadQueue().put({
      ...record,
      reservationId: 'r-other',
      owner: { ...currentOwner(), account: 'anna' },
    })
    const uploads = useUploadsStore()
    await uploads.refresh()
    expect(uploads.foreignText).toBe('1 file of another account is waiting in this browser.')
    expect(uploads.otherServersText).toBe('1 file for another server is waiting in this browser.')
    await uploads.discardForeign()
    expect((await uploadQueue().all()).map((r) => r.reservationId)).toEqual(['r-elsewhere'])
  })
})
