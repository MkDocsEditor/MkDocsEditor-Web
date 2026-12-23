import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

import { ApiClient, setApiClient } from '@/api'
import type { Reservation, ResourceModel } from '@/api'
import { useLiveStore } from '@/stores/live'
import { useNotifyStore } from '@/stores/notify'
import { useTreeStore } from '@/stores/tree'
import { deleteQueue } from '@/sync/deletes'
import { uploadQueue } from '@/sync/uploadQueue'
import { currentOwner, sha256Hex } from '@/sync/uploads'
import { createFetchMock, json, reservationsRoute } from '@/test/fetchMock'
import type { RecordedRequest } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'

import { clearResourceUrls, isResourceLoaded, seedResourceUrl } from '@/services/resourceUrls'
import { useDeletesStore } from './deletes'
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

  it.each([
    ['neu.png', 3, true],
    ['Halter.stl', 3, true],
    ['Halter.stl', 60 * 1024 * 1024, false],
    ['Liste.txt', 6 * 1024 * 1024, false],
    ['Fotos.zip', 3, false],
  ])('keeps the bytes of %s (%i bytes) after its upload: %s', async (name, filesize, kept) => {
    const resource = { ...done, name, path: `Rezepte/Kuchen/${name}`, filesize }
    backend({
      'PUT /reservations/r-1-0000-0000-0000-000000000000/content/': () => json(resource, 201),
    })
    URL.createObjectURL = vi.fn(() => 'blob:1')
    URL.revokeObjectURL = vi.fn()
    clearResourceUrls()
    await useTreeStore().load()
    const uploads = useUploadsStore()
    uploads.start()
    await uploads.stage('s-kuchen', [new File(['abc'], name)])
    await uploads.run()
    await flushPromises()
    expect(uploads.records).toEqual([])
    expect(isResourceLoaded(resource as ResourceModel)).toBe(kept)
    clearResourceUrls()
  })

  it('sends the files once the live connection is back, not only on `online`', async () => {
    let offline = true
    const { routes, items } = reservationsRoute()
    backend({
      'POST /reservations/': (request: RecordedRequest) =>
        offline ? Promise.reject(new TypeError('offline')) : routes['POST /reservations/'](request),
      'PUT /reservations/r-1-0000-0000-0000-000000000000/content/': () => json(done, 201),
    })
    await useTreeStore().load()
    const live = useLiveStore()
    const uploads = useUploadsStore()
    uploads.start()
    live.connectionLost = true
    await uploads.stage('s-kuchen', [png()])
    await uploads.run()
    // too early: the server cannot be reached yet
    window.dispatchEvent(new Event('online'))
    await uploads.run()
    expect(uploads.records).toHaveLength(1)
    offline = false
    live.connectionLost = false
    await vi.waitFor(() => expect(uploads.records).toEqual([]))
    expect(items).toHaveLength(1)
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
    backend({ 'DELETE /reservations/r-other/': () => json({ code: 'not-found' }, 404) })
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
    expect(uploads.foreign.map((r) => r.reservationId)).toEqual(['r-other'])
    await uploads.discardForeign()
    expect(uploads.foreign).toEqual([])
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
    backend({ 'DELETE /reservations/r-other/': () => json({ code: 'not-found' }, 404) })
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
    expect(uploads.foreign.map((r) => r.reservationId)).toEqual(['r-other'])
    expect(uploads.otherServersText).toBe('1 file for another server is waiting in this browser.')
    await uploads.discardForeign()
    expect((await uploadQueue().all()).map((r) => r.reservationId)).toEqual(['r-elsewhere'])
  })

  describe('files of other browsers', () => {
    const reservation = (over: Partial<Reservation> = {}): Reservation => ({
      reservationId: 'r-anna',
      type: 'resource',
      path: 'Rezepte/Kuchen/torte.png',
      id: 'id-torte',
      state: 'registered',
      size: 100,
      received: 0,
      mimeType: 'image/png',
      uploader: { accountId: 'a-anna', displayName: 'Anna', color: '#e91e63' },
      device: 'Pixel 8',
      createdAt: '2026-12-21T10:00:00Z',
      updatedAt: '2026-12-21T10:00:00Z',
      ...over,
    })

    it('shows them in their folders with who uploads them, and this browser’s own once', async () => {
      let list = [reservation()]
      backend({
        'GET /reservations/': () => json({ reservations: list }),
        'POST /reservations/': () => Promise.reject(new TypeError('offline')),
      })
      const tree = useTreeStore()
      await tree.load()
      const uploads = useUploadsStore()
      uploads.start()
      await vi.waitFor(() => expect(tree.get('id-torte')).toBeDefined())
      expect(tree.get('id-torte')).toMatchObject({
        name: 'torte.png',
        pending: {
          state: 'registered',
          uploader: { displayName: 'Anna', device: 'Pixel 8' },
        },
      })
      expect(tree.resolve('s-kuchen', 'torte.png')?.id).toBe('id-torte')

      // this browser's file, also in the server's list: shown as its own, without uploader
      const [own] = await uploads.stage('s-kuchen', [png()])
      list = [
        reservation(),
        reservation({
          reservationId: own!.pending!.reservationId,
          id: 'id-neu',
          path: own!.path!,
          uploader: { accountId: 'me', displayName: 'Ich', color: '#000' },
        }),
        // finished ones are in the tree already
        reservation({ reservationId: 'r-old', id: 'id-old', state: 'done' }),
      ]
      useLiveStore().reservationsVersion++
      await vi.waitFor(() => expect(uploads.reservations).toHaveLength(3))
      const pending = tree
        .section('s-kuchen')!
        .resources.filter((r) => r.pending)
        .map((r) => [r.name, r.pending!.uploader?.displayName ?? 'here'])
      expect(pending).toEqual([
        ['neu.png', 'here'],
        ['torte.png', 'Anna'],
      ])
      expect(tree.get('id-old')).toBeUndefined()
    })

    it('shows a file another account left in this browser from the server’s list', async () => {
      backend({
        'GET /reservations/': () =>
          json({ reservations: [reservation({ reservationId: 'r-other' })] }),
      })
      const now = Date.now()
      await uploadQueue().put({
        reservationId: 'r-other',
        type: 'resource',
        path: 'Rezepte/Kuchen/torte.png',
        sha256: 'abc',
        size: 100,
        mimeType: 'image/png',
        mode: 'create',
        documents: [],
        owner: { ...currentOwner(), account: 'anna' },
        state: 'registered',
        createdAt: now,
        updatedAt: now,
      })
      const tree = useTreeStore()
      await tree.load()
      const uploads = useUploadsStore()
      await uploads.refresh()
      await uploads.fetchReservations()
      expect(uploads.foreign).toHaveLength(1)
      expect(tree.resolve('s-kuchen', 'torte.png')).toMatchObject({
        id: 'id-torte',
        pending: { uploader: { displayName: 'Anna' } },
      })
    })

    it('leaves the tree alone when the list did not change', async () => {
      let list = [reservation()]
      backend({ 'GET /reservations/': () => json({ reservations: list }) })
      await useTreeStore().load()
      const uploads = useUploadsStore()
      await uploads.fetchReservations()
      const first = uploads.reservations
      list = [reservation()]
      await uploads.fetchReservations()
      expect(uploads.reservations).toBe(first)
      // a finished file is in the tree already
      list = [reservation(), reservation({ reservationId: 'r-old', id: 'id-old', state: 'done' })]
      await uploads.fetchReservations()
      expect(uploads.reservations).toBe(first)
      list = [reservation({ state: 'receiving', received: 50 })]
      await uploads.fetchReservations()
      expect(uploads.reservations).not.toBe(first)
      expect(useTreeStore().get('id-torte')).toMatchObject({ pending: { received: 50 } })
    })

    it('fetches the list at most once a second however often the tree changes', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      try {
        let fetches = 0
        backend({
          'GET /reservations/': () => {
            fetches++
            return json({ reservations: [] })
          },
        })
        await useTreeStore().load()
        const uploads = useUploadsStore()
        uploads.start()
        await vi.waitFor(() => expect(fetches).toBe(1))
        for (let i = 0; i < 20; i++) {
          useLiveStore().reservationsVersion++
          await nextTick()
        }
        expect(fetches).toBe(1)
        // the last change still counts
        await vi.advanceTimersByTimeAsync(1_000)
        expect(fetches).toBe(2)
      } finally {
        vi.useRealTimers()
      }
    })

    it('has none on a server without the list', async () => {
      backend()
      const uploads = useUploadsStore()
      await uploads.fetchReservations()
      expect(uploads.reservations).toEqual([])
    })

    it('takes the path the server has for a file of this browser after a move', async () => {
      let list: Reservation[] = []
      backend({
        'GET /reservations/': () => json({ reservations: list }),
        'PUT /reservations/r-1-0000-0000-0000-000000000000/content/': () =>
          new Promise<Response>(() => undefined),
      })
      await useTreeStore().load()
      const uploads = useUploadsStore()
      const [own] = await uploads.stage('s-kuchen', [png()])
      const reservationId = own!.pending!.reservationId
      await vi.waitFor(async () =>
        expect((await uploadQueue().get(reservationId))?.state).toBe('uploading'),
      )
      list = [reservation({ reservationId, id: 'id-moved', path: 'Rezepte/Brot/neu.png' })]
      await uploads.fetchReservations()
      expect(await uploadQueue().get(reservationId)).toMatchObject({
        finalPath: 'Rezepte/Brot/neu.png',
        finalId: 'id-moved',
      })
      expect(uploads.records[0]).toMatchObject({ finalPath: 'Rezepte/Brot/neu.png' })
    })
  })

  it('shows a notice for a refused file until it is closed', async () => {
    backend({
      'POST /reservations/': (request: RecordedRequest) => {
        const body = JSON.parse(String(request.body)) as { items: { reservationId: string }[] }
        return json({
          results: body.items.map((item) => ({
            reservationId: item.reservationId,
            state: 'rejected',
            reason: 'quota',
            renamed: false,
          })),
        })
      },
    })
    await useTreeStore().load()
    const uploads = useUploadsStore()
    await uploads.stage('s-kuchen', [png()])
    await vi.waitFor(() => expect(uploads.notices).toHaveLength(1))
    await uploads.dismiss(uploads.notices[0]!.reservationId)
    expect(uploads.notices).toEqual([])
    // the file stays, listed as failed
    expect(uploads.records.map((r) => r.state)).toEqual(['rejected'])
  })

  it('takes over a replace the server does not have yet, with the version before it', async () => {
    const offline = () => Promise.reject(new TypeError('offline'))
    backend({
      'POST /reservations/': offline,
      'DELETE /reservations/r-1-0000-0000-0000-000000000000/': offline,
      'GET /resource/r-apfel/content/': () => new Response('alt'),
    })
    const tree = useTreeStore()
    await tree.load()
    useLiveStore().connectionLost = true
    const uploads = useUploadsStore()
    const apfel = () => tree.get('r-apfel') as ResourceModel
    expect(await uploads.replace(apfel(), png('apfel.png', 5))).toBe('staged')
    const first = uploads.stagedReplace('r-apfel')!
    expect(first.base!.sha256).toHaveLength(64)

    vi.mocked(crypto.randomUUID).mockReturnValue('r-2-0000-0000-0000-000000000000')
    expect(await uploads.replace(apfel(), png('apfel.png', 7))).toBe('staged')
    const second = uploads.stagedReplace('r-apfel')!
    expect(second.reservationId).toBe('r-2-0000-0000-0000-000000000000')
    // the server never had the first new version: the second names the version before it
    expect(second.base).toEqual(first.base)
    expect(second.size).toBe(7)
    expect((await uploadQueue().get(first.reservationId))?.state).toBe('cancelled')
    expect(uploads.records.map((r) => r.reservationId)).toEqual([second.reservationId])
  })

  it('takes over a refused replace too: the server never applied it', async () => {
    const offline = () => Promise.reject(new TypeError('offline'))
    backend({
      'POST /reservations/': offline,
      'DELETE /reservations/r-1-0000-0000-0000-000000000000/': offline,
      'GET /resource/r-apfel/content/': () => new Response('alt'),
    })
    const tree = useTreeStore()
    await tree.load()
    useLiveStore().connectionLost = true
    const uploads = useUploadsStore()
    expect(await uploads.replace(tree.get('r-apfel') as ResourceModel, png('apfel.png', 5))).toBe(
      'staged',
    )
    const first = uploads.stagedReplace('r-apfel')!
    await uploadQueue().patch(first.reservationId, { state: 'rejected', reason: 'too-large' })
    await uploads.refresh()
    expect(uploads.stagedReplace('r-apfel')?.reservationId).toBe(first.reservationId)

    vi.mocked(crypto.randomUUID).mockReturnValue('r-2-0000-0000-0000-000000000000')
    expect(await uploads.replace(tree.get('r-apfel') as ResourceModel, png('apfel.png', 7))).toBe(
      'staged',
    )
    expect(uploads.stagedReplace('r-apfel')!.base).toEqual(first.base)
  })

  it('stages nothing when the download for a replace got a version the tree did not know', async () => {
    let tree = sampleTree()
    backend({
      'GET /section/': () => json(tree),
      'GET /resource/r-apfel/content/': () => {
        // the server has a newer version by now, which nobody saw here
        tree = structuredClone(tree)
        const kuchen = tree.subsections[0]!.subsections[0]!
        kuchen.resources.find((r) => r.id === 'r-apfel')!.filesize = 4711
        return new Response('neu')
      },
    })
    const store = useTreeStore()
    await store.load()
    const uploads = useUploadsStore()
    const seen = store.get('r-apfel') as ResourceModel
    expect(await uploads.replace(seen, png('apfel.png', 5))).toBe('changed')
    expect(uploads.stagedReplace('r-apfel')).toBeUndefined()
    // the tree shows it now, so the question is about that version
    expect((store.get('r-apfel') as ResourceModel).filesize).toBe(4711)
  })

  it('asks for the tree again when one was loading before the download', async () => {
    let tree = sampleTree()
    let release: (() => void) | undefined
    let loads = 0
    backend({
      'GET /section/': async () => {
        const answer = tree
        loads += 1
        // the second load has its answer before the file changes, and it arrives after that
        if (loads === 2) await new Promise<void>((resolve) => (release = resolve))
        return json(answer)
      },
      'GET /resource/r-apfel/content/': async () => {
        tree = structuredClone(tree)
        const kuchen = tree.subsections[0]!.subsections[0]!
        kuchen.resources.find((r) => r.id === 'r-apfel')!.filesize = 4711
        setTimeout(() => release!(), 20)
        // the download ends in a later millisecond than the load began
        await new Promise((resolve) => setTimeout(resolve, 5))
        return new Response('neu')
      },
    })
    const store = useTreeStore()
    await store.load()
    const seen = store.get('r-apfel') as ResourceModel
    void store.load()
    expect(await useUploadsStore().replace(seen, png('apfel.png', 5))).toBe('changed')
    expect(loads).toBe(3)
  })

  it.each(['is lost', 'hangs'])(
    'says that the connection was lost when it %s after the download for a replace',
    async (what) => {
      let gone = false
      backend({
        'GET /section/': () => {
          if (!gone) return json(sampleTree())
          return what === 'hangs'
            ? new Promise<Response>(() => undefined)
            : Promise.reject(new TypeError('offline'))
        },
        'GET /resource/r-apfel/content/': () => {
          gone = true
          return new Response('alt')
        },
      })
      const store = useTreeStore()
      await store.load()
      const uploads = useUploadsStore()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const replaced = uploads.replace(store.get('r-apfel') as ResourceModel, png('apfel.png', 5))
        await vi.advanceTimersByTimeAsync(11_000)
        expect(await replaced).toBe('failed')
      } finally {
        vi.useRealTimers()
      }
      expect(useNotifyStore().queue.at(-1)?.text).toContain('The connection to the server was lost')
      expect(uploads.stagedReplace('r-apfel')).toBeUndefined()
    },
  )

  it('keeps the version it replaces while its hash is not known', async () => {
    const blobs: Blob[] = []
    URL.createObjectURL = vi.fn((blob: Blob) => `blob:${blobs.push(blob) - 1}`)
    URL.revokeObjectURL = vi.fn()
    clearResourceUrls()
    vi.stubGlobal('fetch', (url: string) =>
      Promise.resolve({ blob: () => Promise.resolve(blobs[Number(url.slice('blob:'.length))]) }),
    )
    const store = useTreeStore()
    const apfel = () => store.get('r-apfel') as ResourceModel
    backend({
      'POST /reservations/': () => Promise.reject(new TypeError('offline')),
      // asked first: newer versions load meanwhile
      'GET /server-info/': () => {
        for (const text of ['neuer', 'am neuesten'])
          seedResourceUrl({ ...apfel(), filesize: text.length }, new Blob([text]))
        return json({ maxUploadBytes: 1000 })
      },
    })
    await store.load()
    const seen = apfel()
    seedResourceUrl(seen, new Blob(['gesehen']))
    const uploads = useUploadsStore()
    expect(await uploads.replace(seen, png('apfel.png', 5))).toBe('staged')
    expect(uploads.stagedReplace('r-apfel')!.base!.sha256).toBe(
      await sha256Hex(new Blob(['gesehen'])),
    )
    clearResourceUrls()
    vi.unstubAllGlobals()
  })

  it('says why a file cannot be replaced offline when its version is not here', async () => {
    const offline = () => Promise.reject(new TypeError('offline'))
    backend({ 'GET /resource/r-apfel/content/': offline })
    const tree = useTreeStore()
    await tree.load()
    useLiveStore().connectionLost = true
    const uploads = useUploadsStore()
    const apfel = tree.get('r-apfel') as ResourceModel
    expect(await uploads.replace(apfel, png('apfel.png', 5))).toBe('failed')
    expect(useNotifyStore().queue.at(-1)?.text).toContain('Open the file once while online')
  })

  it('tags the name of a file added while the server is out of reach, also on a network', async () => {
    backend({ 'POST /reservations/': () => Promise.reject(new TypeError('offline')) })
    await useTreeStore().load()
    // the browser is online, but the wiki's live connection broke
    useLiveStore().connectionLost = true
    const [created] = await useUploadsStore().stage('s-kuchen', [png('Garten.png')])
    expect(created!.name).toBe('Garten-r100.png')
  })

  it('logs when the queues cannot be read, instead of losing the error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(uploadQueue(), 'all').mockRejectedValue(new Error('no database'))
    vi.spyOn(deleteQueue(), 'all').mockRejectedValue(new Error('no database'))
    useUploadsStore().runSoon()
    useDeletesStore().runSoon()
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2))
  })
})
