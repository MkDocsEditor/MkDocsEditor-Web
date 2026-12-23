import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { ReservationDocument, ReservationItem, ResourceModel } from '@/api'
import { createFetchMock, json } from '@/test/fetchMock'
import type { RecordedRequest } from '@/test/fetchMock'
import { installLocks } from '@/test/locks'

import { loadAutomerge } from './automerge'
import { deleteQueue, memoryDeleteQueue, setDeleteQueue } from './deletes'
import { localCopies } from './localCopies'
import { createLocalFolder, createLocalPage, renamePage } from './localPages'
import { getOfflineStore } from './offlineStore'
import { memoryPageQueue, pageQueue, setPageQueue } from './pageQueue'
import { dueItems, forgetRebased } from './renamedItems'
import { TAB_ID, setUploadQueue, uploadQueue } from './uploadQueue'
import type { StagedUpload } from './uploadQueue'
import {
  CHUNK_BYTES,
  cancelUpload,
  cleanUpUploads,
  currentOwner,
  discardUploads,
  onUploads,
  ownUploads,
  pageActorChanged,
  registerUntilAnswered,
  registerStaged,
  reopenGate,
  replaceNotices,
  closeReplaceNotice,
  onReplaced,
  useMineInPages,
  retryUpload,
  runUploads,
  stageFile,
  uploadGate,
} from './uploads'

type Handler = (request: RecordedRequest) => Response | Promise<Response>

interface FakeServer {
  /** Bytes the server has, per reservation. */
  received: Map<string, number>
  /** Content-Range headers of every PUT. */
  ranges: string[]
  /** Items of every registration call. */
  registered: { reservationId: string; documents?: unknown[] }[][]
}

/**
 * A server that registers every file and takes its chunks in order. `put` may answer a PUT
 * differently (return undefined for the normal answer).
 */
function fakeServer(
  options: {
    register?: Handler
    /** Waited for before a registration is answered; the server has it by then. */
    beforeAnswer?: (request: RecordedRequest) => Promise<void>
    put?: (
      request: RecordedRequest,
      id: string,
    ) => Response | undefined | Promise<Response | undefined>
  } = {},
) {
  const server: FakeServer = { received: new Map(), ranges: [], registered: [] }
  const register: Handler = async (request) => {
    const body = JSON.parse(String(request.body)) as {
      items: { reservationId: string; path: string; documents?: unknown[] }[]
    }
    server.registered.push(body.items)
    await options.beforeAnswer?.(request)
    return json({
      results: body.items.map((item) => ({
        reservationId: item.reservationId,
        state: 'registered',
        path: item.path,
        id: `id-${item.path}`,
        received: server.received.get(item.reservationId) ?? 0,
      })),
    })
  }
  const put: Handler = async (request) => {
    const id = new URL(request.url).pathname.split('/')[2]!
    const range = request.headers.get('Content-Range')!
    server.ranges.push(range)
    const special = await options.put?.(request, id)
    if (special) return special
    const [, first, last, size] = /bytes (\d+)-(\d+)\/(\d+)/.exec(range)!.map(Number)
    if (first !== (server.received.get(id) ?? 0))
      return json(
        {
          message: 'offset',
          details: { reason: 'offset', received: server.received.get(id) ?? 0 },
        },
        409,
      )
    server.received.set(id, last! + 1)
    if (last! + 1 < size!)
      return new Response(null, {
        status: 204,
        headers: { 'Reservation-Received': String(last! + 1) },
      })
    const resource: ResourceModel = {
      type: 'resource',
      id: `final-${id}`,
      name: 'photo.jpg',
      path: 'Kitchen/photo.jpg',
      filesize: size!,
      modtime: '2026-12-21T10:00:00Z',
    }
    return json(resource, 201)
  }
  const mock = createFetchMock({
    'POST /reservations/': options.register ?? register,
    ...Object.fromEntries(
      ['r-1', 'r-2', 'r-big'].map((id) => [`PUT /reservations/${id}/content/`, put]),
    ),
    ...Object.fromEntries(
      ['r-1', 'r-2'].map((id) => [
        `DELETE /reservations/${id}/`,
        () => new Response(null, { status: 204 }),
      ]),
    ),
  })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  return { server, mock }
}

const bytes = (size: number, type = 'image/jpeg') => new Blob([new Uint8Array(size)], { type })

async function stage(
  reservationId = 'r-1',
  blob = bytes(10),
  documents = [] as StagedUpload['documents'],
  path = 'Kitchen/photo.jpg',
) {
  return (
    await stageFile({
      reservationId,
      blob,
      path,
      mimeType: blob.type,
      documents,
    })
  ).record
}

describe('uploads', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    reopenGate()
  })
  afterEach(() => {
    setUploadQueue(null)
    setPageQueue(null)
    localStorage.clear()
    forgetRebased()
  })

  it('registers a staged file with its page, sends it and drops it only when done', async () => {
    const { server } = fakeServer()
    const finished: [StagedUpload, ResourceModel | null][] = []
    const off = onUploads({ done: (record, resource) => finished.push([record, resource]) })
    const documents = [
      {
        id: 'd-1',
        actorId: 'a-1',
        path: 'Kitchen/index.md',
        destination: 'photo.jpg',
      },
    ]
    await stage('r-1', bytes(10), documents)
    expect((await ownUploads())[0]!.state).toBe('staged')

    expect(await runUploads()).toBe('finished')
    off()
    expect(server.registered[0]![0]!.documents).toEqual(documents)
    expect(server.ranges).toEqual(['bytes 0-9/10'])
    expect(finished[0]![1]!.id).toBe('final-r-1')
    expect(finished[0]![0].finalId).toBe('final-r-1')
    expect(await uploadQueue().get('r-1')).toBeUndefined()
    expect(await uploadQueue().blob(finished[0]![0].sha256)).toBeUndefined()
  })

  it('sends large files in chunks and resumes where the server is', async () => {
    const size = CHUNK_BYTES + 100
    let failOnce = true
    const { server } = fakeServer({
      put: () => {
        if (!failOnce) return undefined
        failOnce = false
        // the first chunk arrived, but the answer got lost
        server.received.set('r-big', CHUNK_BYTES)
        return json(
          { message: 'offset', details: { reason: 'offset', received: CHUNK_BYTES } },
          409,
        )
      },
    })
    await stage('r-big', bytes(size))
    const progress: number[] = []
    expect(await runUploads({ progress: (_, sent) => progress.push(sent) })).toBe('finished')
    expect(server.ranges).toEqual([
      `bytes 0-${CHUNK_BYTES - 1}/${size}`,
      `bytes ${CHUNK_BYTES}-${size - 1}/${size}`,
    ])
    expect(await ownUploads()).toEqual([])
  })

  it('registers again when the server forgot the file, but gives up for this run after three times', async () => {
    const { server } = fakeServer({ put: () => json({ message: 'gone' }, 404) })
    await stage()
    expect(await runUploads()).toBe('finished')
    // the first registration and three more after each 404
    expect(server.registered).toHaveLength(4)
    const [record] = await ownUploads()
    // registered once more, but not sent again in this run
    expect(record!.state).toBe('registered')
    expect(record!.received).toBe(0)
  })

  it('rejects a file after three wrong checksums in a row and keeps it', async () => {
    const { server } = fakeServer({ put: () => json({ message: 'hash' }, 422) })
    await stage()
    expect(await runUploads()).toBe('finished')
    expect(server.ranges).toHaveLength(3)
    const [record] = await ownUploads()
    expect(record).toMatchObject({ state: 'rejected', reason: 'hash-mismatch' })
  })

  it('rejects a file the server refuses for good', async () => {
    fakeServer({
      put: () => json({ message: 'blocked', details: { reason: 'blocked' } }, 409),
    })
    await stage()
    expect(await runUploads()).toBe('finished')
    expect((await ownUploads())[0]).toMatchObject({ state: 'rejected', reason: 'blocked' })
  })

  it('stops offline and keeps the file for the next run', async () => {
    fakeServer({ register: () => Promise.reject(new TypeError('Failed to fetch')) })
    await stage()
    expect(await runUploads()).toBe('offline')
    expect((await ownUploads())[0]!.state).toBe('staged')
  })

  it('leaves the files of other accounts alone', async () => {
    const { mock } = fakeServer()
    const now = Date.now()
    await uploadQueue().put({
      reservationId: 'r-2',
      type: 'resource',
      path: 'x.jpg',
      sha256: 'abc',
      size: 1,
      mimeType: 'image/jpeg',
      mode: 'create',
      documents: [],
      owner: { ...currentOwner(), account: 'someone-else' },
      state: 'staged',
      createdAt: now,
      updatedAt: now,
    })
    expect(await runUploads()).toBe('finished')
    await uploadGate()
    expect(mock.requests).toEqual([])
    expect(await uploadQueue().get('r-2')).toBeDefined()
  })

  describe('gate', () => {
    it('opens at once without staged files', async () => {
      const { mock } = fakeServer()
      await uploadGate()
      expect(mock.requests).toEqual([])
    })

    it('opens after the registration', async () => {
      fakeServer()
      await stage()
      await uploadGate()
      expect((await ownUploads())[0]!.state).toBe('registered')
    })

    describe('with a slow or changing network', () => {
      afterEach(() => vi.useRealTimers())

      /** A staged file, and a clock that only the test moves on. */
      async function stageWithClock(): Promise<void> {
        await stage()
        vi.useFakeTimers()
      }
      const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
      const online = () => globalThis.dispatchEvent(new Event('online'))
      /** Whether `promise` is settled. */
      function settled(promise: Promise<unknown>): () => boolean {
        let done = false
        void promise.catch(() => undefined).then(() => (done = true))
        return () => done
      }
      const state = async () => (await ownUploads())[0]!.state

      /** A server that gets a registration, and whose answer never arrives while `hangs()`. */
      const hanging = (hangs: () => boolean) =>
        fakeServer({
          beforeAnswer: (request) => (hangs() ? answerAfter(request, Infinity) : Promise.resolve()),
        })
      const answerAfter = (request: RecordedRequest, ms: number) =>
        new Promise<void>((resolve, reject) => {
          if (ms < Infinity) setTimeout(resolve, ms)
          request.signal!.addEventListener('abort', () => reject(new Error('aborted')))
        })

      it('opens after its time without an answer, then stays open until the network changes', async () => {
        let answer: (response: Response) => void = () => undefined
        const { mock } = fakeServer({
          register: () => new Promise<Response>((resolve) => (answer = resolve)),
        })
        await stageWithClock()
        const first = settled(uploadGate(20))
        await pass(19)
        expect(first()).toBe(false)
        await pass(1)
        expect(first()).toBe(true)
        // the registration still hangs: further connects do not wait for it
        const second = settled(uploadGate(20))
        await pass(0)
        expect(second()).toBe(true)
        expect(mock.requests).toHaveLength(1)
        expect(await state()).toBe('staged')
        answer(json({ message: 'late' }, 500))
        await expect(registerStaged()).rejects.toThrow('late')
      })

      it.each([
        ['at once when it ran for a while', 510, 0],
        ['in a moment when it just started', 100, 400],
      ])(
        'repeats a registration from before the network was back, %s',
        async (_when, ran, after) => {
          let lost = true
          const { server, mock } = hanging(() => lost)
          await stageWithClock()
          const before = settled(uploadGate(10_000))
          await pass(ran)
          expect(mock.requests).toHaveLength(1)
          lost = false
          online()
          // every connect waits until the server has the file
          const gate = settled(uploadGate(10_000))
          await pass(Math.max(after - 1, 0))
          expect([before(), gate()]).toEqual([after === 0, after === 0])
          await pass(1)
          expect([before(), gate()]).toEqual([true, true])
          expect(mock.requests).toHaveLength(2)
          expect(server.registered[1]).toEqual(server.registered[0])
          expect(await state()).toBe('registered')
        },
      )

      it('repeats a registration soon, also when the clock was set back', async () => {
        let lost = true
        hanging(() => lost)
        await stageWithClock()
        const gate = settled(uploadGate(10_000))
        await pass(1_000)
        vi.setSystemTime(Date.now() - 3_600_000)
        lost = false
        online()
        await pass(500)
        expect(gate()).toBe(true)
        expect(await state()).toBe('registered')
      })

      it('a registration asked for once the network is back is a new one', async () => {
        let lost = true
        const { mock } = hanging(() => lost)
        await stageWithClock()
        const before = registerStaged()
        const failure = before.catch((error: unknown) => error)
        await pass(510)
        expect(mock.requests).toHaveLength(1)
        lost = false
        online()
        await registerStaged()
        expect(String(await failure)).toContain('The network changed')
        expect(await state()).toBe('registered')
      })

      it('a gate that gave up after the network was back does not open the next one', async () => {
        let lost = true
        const { mock } = hanging(() => lost)
        await stageWithClock()
        const before = settled(uploadGate(100))
        await pass(50)
        expect(mock.requests).toHaveLength(1)
        online()
        await pass(50)
        expect(before()).toBe(true)
        lost = false
        const next = settled(uploadGate(10_000))
        await pass(0)
        expect(next()).toBe(false)
        await pass(400)
        expect(next()).toBe(true)
        expect(await state()).toBe('registered')
      })

      it('a registration without an answer ends after 30 s', async () => {
        hanging(() => true)
        await stageWithClock()
        const failure = registerStaged().catch((error: unknown) => error)
        const done = settled(failure)
        await pass(29_999)
        expect(done()).toBe(false)
        await pass(1)
        expect(done()).toBe(true)
        expect(await failure).toMatchObject({ name: 'TimeoutError' })
      })

      it('a slow registration gets its answer although the network comes and goes', async () => {
        const { server } = fakeServer({ beforeAnswer: (request) => answerAfter(request, 3_000) })
        await stageWithClock()
        const gate = settled(uploadGate(10_000))
        for (let i = 0; i < 100; i++) {
          online()
          await pass(50)
        }
        expect(gate()).toBe(true)
        expect(await state()).toBe('registered')
        // three were ended after 500 ms each, the fourth ran
        expect(server.registered).toHaveLength(4)
      })
    })

    it('stays open after an error until a file is staged', async () => {
      const { mock } = fakeServer({ register: () => json({ message: 'boom' }, 500) })
      await stage('r-1')
      await uploadGate()
      await uploadGate()
      expect(mock.requests).toHaveLength(1)
      await stage('r-2', bytes(3))
      await uploadGate()
      expect(mock.requests).toHaveLength(2)
      reopenGate()
      await uploadGate()
      expect(mock.requests).toHaveLength(3)
    })
  })

  it('ignores a refusal that comes after the folder of the file got another name', async () => {
    setPageQueue(memoryPageQueue())
    const folder = await createLocalFolder('site')
    await pageQueue().patch(folder.reservationId, { state: 'rejected', reason: 'blocked' })
    await stageFile({
      reservationId: 'r-1',
      blob: bytes(10),
      path: 'site/photo.jpg',
      mimeType: 'image/jpeg',
    })
    let answerNow!: () => void
    const waiting = new Promise<void>((resolve) => (answerNow = resolve))
    let asked = false
    fakeServer({
      register: async () => {
        asked = true
        await waiting
        return json({
          results: [{ reservationId: 'r-1', state: 'rejected', reason: 'blocked', path: '' }],
        })
      },
    })
    const registering = registerStaged()
    await vi.waitFor(() => expect(asked).toBe(true))
    await renamePage(folder.reservationId, 'Seiten')
    answerNow()
    await registering
    const [record] = await ownUploads()
    expect(record).toMatchObject({ state: 'staged', path: 'Seiten/photo.jpg' })
    expect(record!.reason).toBeUndefined()
  })

  it('registers a file queued by an older version without what the server does not read', async () => {
    const { mock } = fakeServer()
    const document = { id: 'd-1', actorId: 'a-1', path: 'Kitchen/index.md' }
    await stage('r-1', bytes(10), [{ ...document, epoch: 'e-1' } as ReservationDocument])
    await uploadGate()
    const request = mock.requests.find((r) => r.method === 'POST')!
    const { items } = JSON.parse(String(request.body)) as { items: ReservationItem[] }
    expect(items[0]!.documents).toEqual([document])
  })

  it('registers the files of a page again when its session has a new actor', async () => {
    const { server } = fakeServer()
    const documents = [{ id: 'd-1', actorId: 'a-1', path: 'Kitchen/index.md' }]
    await stage('r-1', bytes(10), documents)
    await uploadGate()
    await pageActorChanged({ id: 'd-1', actorId: 'a-2', text: '', paths: [] })
    const [record] = await ownUploads()
    expect(server.registered.at(-1)![0]!.documents).toEqual([{ ...documents[0], actorId: 'a-2' }])
    expect(record!.documents).toEqual([{ ...documents[0], actorId: 'a-2' }])
  })

  describe('a page whose next edits have another actor', () => {
    const actor = (n: number) => `0${n}`.repeat(16)
    const link = { id: 'd-1', path: 'Kitchen/index.md', destination: 'photo.jpg' }
    const first = { ...link, actorId: actor(1) }
    afterEach(() => localCopies().store.delete('d-1'))

    /**
     * Stores the page: the server has the edits up to `synced` (it is not known which for null),
     * each one of the next actor, or of those in `actors`.
     */
    async function storeEdits(
      texts: string[],
      synced: number | null = 0,
      { actors = texts.map((_, i) => i + 1), savedAt = 1, documentId = 'd-1' } = {},
    ): Promise<void> {
      const A = await loadAutomerge()
      let doc = A.from({ content: '' }, { actor: actor(9) })
      let serverHeads = A.getHeads(doc)
      for (const [i, text] of texts.entries()) {
        doc = A.change(A.clone(doc, { actor: actor(actors[i]!) }), (d) => {
          A.splice(d, ['content'], 0, 0, text)
        })
        if (i + 1 === synced) serverHeads = A.getHeads(doc)
      }
      await localCopies().store.put({
        documentId,
        epoch: 'e-1',
        actorId: actor(actors.at(-1)!),
        bytes: A.save(doc),
        serverHeads: synced === null ? [] : serverHeads,
        savedAt,
        typedAt: 1,
      })
    }

    it.each(['registered', 'uploading'] as const)(
      'registers its %s files again, with each actor that typed a link to them',
      async (state) => {
        const { server } = fakeServer()
        const other = { ...first, id: 'd-2' }
        await stage('r-1', bytes(10), [first, other])
        await stage('r-2', bytes(10), [first], 'Kitchen/other.jpg')
        await uploadGate()
        expect(server.registered).toHaveLength(1)
        await uploadQueue().patch('r-1', { state, received: 4 })
        await storeEdits(['![](photo.jpg) ', 'Text ', '![](photo.jpg) ', '![](more.jpg) '])
        await uploadGate()
        const documents = [first, other, { ...link, actorId: actor(3) }]
        expect(server.registered.at(-1)).toMatchObject([{ reservationId: 'r-1', documents }])
        expect(server.registered.at(-1)).toHaveLength(1)

        // the actor types on, and pastes a link: nothing new for the first file
        await storeEdits(
          ['![](photo.jpg) ', 'Text ', '![](photo.jpg) ', 'x', '![](other.jpg)'],
          0,
          {
            actors: [1, 2, 3, 3, 3],
          },
        )
        await uploadGate()
        expect(server.registered.at(-1)).toMatchObject([
          {
            reservationId: 'r-2',
            documents: [first, { ...link, destination: 'other.jpg', actorId: actor(3) }],
          },
        ])
        await uploadGate()
        expect(server.registered).toHaveLength(3)

        // after an epoch rebase, all its unsent text has one actor again
        await pageActorChanged({ id: 'd-1', actorId: actor(4), text: '', paths: [] })
        expect((await ownUploads())[0]!.documents).toEqual([{ ...first, actorId: actor(4) }, other])
      },
    )

    it('goes on with an upload under way after the registration, and sends nothing twice', async () => {
      const size = 2 * CHUNK_BYTES + 5
      const { server } = fakeServer({
        // the page connects while the first part is on its way
        put: async () => {
          if (server.registered.length > 1) return undefined
          await storeEdits(['![](photo.jpg) ', '![](photo.jpg) '])
          await uploadGate()
          return undefined
        },
      })
      await stage('r-1', bytes(size), [first])
      expect(await runUploads()).toBe('finished')
      expect(await uploadQueue().get('r-1')).toBeUndefined()
      expect(server.registered.map(([item]) => item!.documents!.length)).toEqual([1, 2])
      expect(server.ranges).toEqual([
        'bytes 0-4194303/8388613',
        'bytes 4194304-8388607/8388613',
        'bytes 8388608-8388612/8388613',
      ])
    })

    it('names an actor that linked to a file while it was sent, once it has another name', async () => {
      const items: ReservationItem[] = []
      fakeServer({
        register: (request) => {
          items.push(...(JSON.parse(String(request.body)) as { items: ReservationItem[] }).items)
          const state = items.length > 1 ? 'done' : 'registered'
          const result = { reservationId: 'r-1', state, path: 'Kitchen/photo-2.jpg', id: 'r-1' }
          return json({ results: [{ ...result, received: 0 }] })
        },
        put: () => {
          const resource = { type: 'resource', id: 'r-1', name: 'photo-2.jpg', filesize: 10 }
          return json({ ...resource, path: 'Kitchen/photo-2.jpg', modtime: '' }, 201)
        },
      })
      await stage('r-1', bytes(10), [first])
      await registerStaged()
      await storeEdits(['![](photo.jpg) ', '![](photo.jpg) '])
      expect(await runUploads()).toBe('finished')
      expect(items.map((item) => item.documents)).toEqual([
        [first],
        [{ ...link, actorId: actor(2) }],
      ])
      expect(dueItems()).toEqual([])
    })

    it('names the actors of each page that links to a file', async () => {
      const { server } = fakeServer()
      const other = { ...first, id: 'd-2' }
      await stage('r-1', bytes(10), [first, other])
      await storeEdits(['![](photo.jpg) ', '![](photo.jpg) '])
      await storeEdits(['![](photo.jpg) '], 0, { actors: [3], documentId: 'd-2' })
      await uploadGate()
      await localCopies().store.delete('d-2')
      const documents = [first, other, { ...link, actorId: actor(2) }]
      expect(server.registered[0]![0]!.documents).toEqual([
        ...documents,
        { ...link, id: 'd-2', actorId: actor(3) },
      ])
    })

    it('leaves a file alone that is cancelled while the page is read', async () => {
      const { server } = fakeServer()
      await stage('r-1', bytes(10), [first])
      await uploadGate()
      await storeEdits(['![](photo.jpg) ', '![](photo.jpg) '])
      const store = getOfflineStore()
      const read = store.get.bind(store)
      const get = vi.spyOn(store, 'get').mockImplementation(async (id, strict) => {
        await uploadQueue().patch('r-1', { state: 'cancelled' })
        return read(id, strict)
      })
      await uploadGate()
      get.mockRestore()
      expect((await uploadQueue().get('r-1'))!.state).toBe('cancelled')
      expect(server.registered).toHaveLength(1)
    })

    it('loads the page once for all its files', async () => {
      fakeServer()
      for (let i = 0; i < 5; i++)
        await stage(`r-${i}`, bytes(10), [first], `Kitchen/photo-${i}.jpg`)
      await storeEdits(['![](photo-0.jpg) ', '![](photo-4.jpg) '])
      const load = vi.spyOn(getOfflineStore(), 'get')
      const loads = () => load.mock.calls.filter(([id]) => id.endsWith('d-1')).length
      await registerStaged()
      expect(loads()).toBe(1)
      load.mockRestore()
      const actors = (await ownUploads()).map((r) => r.documents.length)
      expect(actors).toEqual([1, 1, 1, 1, 2])
    })

    it('leaves out an actor whose links the server has, but not the one of the copy', async () => {
      const { server } = fakeServer()
      await stage('r-1', bytes(10), [first])
      await storeEdits(['Text ', '![](photo.jpg) ', '![](photo.jpg) '], 3)
      await uploadGate()
      const documents = [first, { ...link, actorId: actor(3) }]
      expect(server.registered.at(-1)).toMatchObject([{ documents }])
    })

    it('leaves out an actor that linked in edits the server has, and typed only text since', async () => {
      const { server } = fakeServer()
      await stage('r-1', bytes(10), [first])
      await storeEdits(['![](photo.jpg) ', 'Text ', 'Text '], 1, { actors: [2, 2, 3] })
      await uploadGate()
      expect(server.registered.at(-1)).toMatchObject([{ documents: [first] }])
    })

    it('names only the actor of the copy when it is not known what the server has', async () => {
      const { server } = fakeServer()
      await stage('r-1', bytes(10), [first])
      await storeEdits(['![](photo.jpg) ', '![](photo.jpg) ', '![](photo.jpg) '], null, {
        actors: [2, 3, 3],
      })
      await uploadGate()
      const documents = [first, { ...link, actorId: actor(3) }]
      expect(server.registered.at(-1)).toMatchObject([{ documents }])
    })

    it('names the actors of a copy stored after a rebase', async () => {
      const { server } = fakeServer()
      await stage('r-1', bytes(10), [first])
      await pageActorChanged({ id: 'd-1', actorId: actor(4), text: '', paths: [] })
      await storeEdits(['![](photo.jpg) '], 0, { actors: [5], savedAt: Date.now() + 1000 })
      await uploadGate()
      const documents = [4, 5].map((n) => ({ ...link, actorId: actor(n) }))
      expect(server.registered.at(-1)).toMatchObject([{ documents }])
    })

    it('leaves a refused file to the user, and names no more actors than the server takes', async () => {
      fakeServer()
      const many = Array.from({ length: 99 }, (_, i) => ({ ...first, id: `d-${i + 1}` }))
      const { reservationId } = await stage('r-1', bytes(10), many)
      await uploadQueue().patch(reservationId, { state: 'rejected', reason: 'blocked' })
      await uploadQueue().patch(reservationId, { state: 'staged' })
      await storeEdits(['![](photo.jpg) ', '![](photo.jpg) '], 0, { actors: [2, 3] })
      await registerUntilAnswered()
      const { documents } = (await ownUploads())[0]!
      expect(documents).toHaveLength(100)
      expect(documents.slice(0, 99)).toEqual(many)
    })

    it('registers a file also when the copy of the page cannot be read', async () => {
      const { server } = fakeServer()
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      await stage('r-1', bytes(10), [first])
      await localCopies().store.put({
        documentId: 'd-1',
        epoch: 'e-1',
        actorId: actor(1),
        bytes: new Uint8Array([1]),
        serverHeads: [],
        savedAt: 1,
      })
      await uploadGate()
      expect(server.registered.at(-1)).toMatchObject([{ documents: [first] }])
      expect(warned).toHaveBeenCalled()
      warned.mockRestore()
    })
  })

  describe('a page with a new actor that only links to a pending file', () => {
    const own = { id: 'd-1', actorId: 'a-1', path: 'Kitchen/index.md' }
    const linking = (id: string, actorId = 'b-2') => ({
      id,
      actorId,
      text: '![](../Kitchen/photo.jpg)',
      paths: ['Garden/index.md'],
      typedAt: 1,
    })
    const link = { path: 'Garden/index.md', destination: '../Kitchen/photo.jpg' }

    /**
     * A server that creates the file as `photo-2.jpg`, and refuses a pending one that names only
     * pages that are gone.
     */
    function server(pages: string[]) {
      const items: ReservationItem[] = []
      let done = false
      fakeServer({
        register: (request) => {
          const [item] = (JSON.parse(String(request.body)) as { items: ReservationItem[] }).items
          items.push(item!)
          const named = item!.documents ?? []
          const refused = !done && named.length > 0 && !named.some((d) => pages.includes(d.id!))
          const answer = refused
            ? { state: 'rejected', reason: 'page-deleted' }
            : { state: done ? 'done' : 'registered', path: 'Kitchen/photo-2.jpg', id: 'r-1' }
          return json({ results: [{ reservationId: 'r-1', received: 0, ...answer }] })
        },
        put: () => {
          done = true
          const resource = { type: 'resource', id: 'r-1', name: 'photo-2.jpg', filesize: 10 }
          return json({ ...resource, path: 'Kitchen/photo-2.jpg', modtime: '' }, 201)
        },
      })
      return items
    }

    it('does not get the file refused when it is deleted meanwhile', async () => {
      const items = server([])
      await stage('r-1', bytes(10), [])
      await pageActorChanged(linking('d-gone'))
      expect(await runUploads()).toBe('finished')
      expect(await uploadQueue().get('r-1')).toBeUndefined()
      expect(items[0]!.documents).toBeUndefined()
    })

    it('does not hold the file back when it is not on the server', async () => {
      const items = server(['d-1'])
      const { reservationId: refused } = await createLocalPage('Garden/index.md')
      await pageQueue().patch(refused, { state: 'rejected', reason: 'refused' })
      await stage('r-1', bytes(10), [own])
      await pageActorChanged(linking(refused))
      expect(await runUploads()).toBe('finished')
      expect(await uploadQueue().get('r-1')).toBeUndefined()
      expect(items[0]!.documents).toEqual([own])
    })

    it('is told to the server once the file is done, also after a reload', async () => {
      const items = server(['d-1', 'd-2'])
      await stage('r-1', bytes(10), [own])
      await pageActorChanged(linking('d-2'))
      // the next epoch brings another actor
      await pageActorChanged(linking('d-2', 'b-3'))
      // a reload: only what is stored is left
      forgetRebased()
      expect(await runUploads()).toBe('finished')
      expect(items.map((item) => item.documents)).toEqual([
        [own],
        [{ id: 'd-2', actorId: 'b-3', ...link }],
      ])
    })

    it.each([
      ['while the file is sent', true],
      ['after the file is done', false],
    ])(
      'keeps its link to the other file, typed once the new name was known: rebased %s',
      async (_, early) => {
        const items = server(['d-1', 'd-2'])
        await stage('r-1', bytes(10), [own])
        await registerStaged()
        await new Promise((r) => setTimeout(r, 5))
        const rebased = { ...linking('d-2'), typedAt: Date.now() }
        if (early) await pageActorChanged(rebased)
        await new Promise((r) => setTimeout(r, 5))
        expect(await runUploads()).toBe('finished')
        if (!early) await pageActorChanged(rebased)
        await uploadGate()
        expect(items.map((item) => item.documents)).toEqual([[own]])
        expect(dueItems()).toEqual([])
      },
    )

    it('has its link corrected when it was typed before the new name was known', async () => {
      const items = server(['d-1', 'd-2'])
      const typedAt = Date.now()
      await stage('r-1', bytes(10), [own])
      await registerStaged()
      await pageActorChanged({ ...linking('d-2'), typedAt })
      // a reload: only what is stored is left
      forgetRebased()
      expect(await runUploads()).toBe('finished')
      await uploadGate()
      expect(items.map((item) => item.documents)).toEqual([
        [own],
        [{ id: 'd-2', actorId: 'b-2', ...link }],
      ])
    })

    it('leaves a noted page as it was when more was typed there under the new name', async () => {
      server(['d-1', 'd-2'])
      await stage('r-1', bytes(10), [own])
      await pageActorChanged(linking('d-2'))
      await pageActorChanged({ ...linking('d-2', 'b-3'), typedAt: Date.now() + 1000 })
      expect((await uploadQueue().get('r-1'))!.linked).toMatchObject([{ actorId: 'b-2' }])
    })

    it('does not save a file whose own page is gone', async () => {
      const items = server(['d-2'])
      await stage('r-1', bytes(10), [own])
      await pageActorChanged(linking('d-2'))
      await runUploads()
      expect(await uploadQueue().get('r-1')).toMatchObject({
        state: 'rejected',
        reason: 'page-deleted',
      })
      expect(items).toHaveLength(1)

      // but trying again uses the page that links to it
      await retryUpload('r-1')
      expect(await runUploads()).toBe('finished')
      expect(items[1]!.documents).toEqual([{ id: 'd-2', actorId: 'b-2', ...link }])
      expect(await uploadQueue().get('r-1')).toBeUndefined()
    })

    it.each([
      ['page-deleted', true, 'b-2'],
      ['page-deleted', false, 'a-1'],
      ['blocked', true, 'a-1'],
    ])(
      'names after a refusal (%s, linked: %s) the pages of %s',
      async (reason, linked, actorId) => {
        server(['d-1', 'd-2'])
        await stage('r-1', bytes(10), [own])
        if (linked) await pageActorChanged(linking('d-2'))
        await uploadQueue().patch('r-1', { state: 'rejected', reason })
        await retryUpload('r-1')
        const record = (await uploadQueue().get('r-1'))!
        expect(record).toMatchObject({ state: 'staged', documents: [{ actorId }] })
        // the page that links to it is there once
        expect(record.linked?.length ?? 0).toBe(linked && reason === 'blocked' ? 1 : 0)
      },
    )
  })

  describe('a file that is done under another name', () => {
    const documents = [{ id: 'd-1', actorId: 'a-1', path: 'Kitchen/index.md' }]
    const rebasedPage = {
      id: 'd-1',
      actorId: 'a-2',
      text: 'Mine: ![](photo.jpg)',
      paths: ['Kitchen/index.md'],
      typedAt: 1,
    }
    const named = { id: 'd-1', actorId: 'a-2', path: 'Kitchen/index.md', destination: 'photo.jpg' }

    /** The server has the file as `photo-2.jpg`, and answers a repeated registration `again`. */
    async function sent(again: object | null) {
      const items: ReservationItem[][] = []
      const { mock } = fakeServer({
        register: (request) => {
          const body = JSON.parse(String(request.body)) as { items: ReservationItem[] }
          items.push(body.items)
          if (items.length > 1 && again === null) return Promise.reject(new TypeError('offline'))
          return json({
            results: [
              {
                reservationId: 'r-1',
                ...(items.length > 1
                  ? again
                  : {
                      state: 'done',
                      path: 'Kitchen/photo-2.jpg',
                      id: 'r-1',
                      renamed: true,
                    }),
              },
            ],
          })
        },
      })
      await stage('r-1', bytes(10), documents)
      await registerStaged()
      expect(await ownUploads()).toEqual([])
      expect(await uploadQueue().get('r-1')).toBeUndefined()
      return { items, mock }
    }

    it('is registered again when a page that links to it has a new actor', async () => {
      const { items } = await sent({ state: 'done', path: 'Kitchen/photo-2.jpg', id: 'r-1' })
      await pageActorChanged(rebasedPage)
      expect(items).toHaveLength(2)
      expect(items[1]![0]).toMatchObject({
        reservationId: 'r-1',
        type: 'resource',
        path: 'Kitchen/photo.jpg',
        sha256: items[0]![0]!.sha256,
        size: 10,
        documents: [named],
      })
      // once is enough
      await uploadGate()
      expect(items).toHaveLength(2)
      // the next epoch brings another actor
      await pageActorChanged({ ...rebasedPage, actorId: 'a-3' })
      expect(items[2]![0]!.documents).toEqual([{ ...named, actorId: 'a-3' }])
    })

    it('is not registered again for a page that does not link to it', async () => {
      const { items } = await sent({ state: 'done' })
      await pageActorChanged({ ...rebasedPage, text: '![](other.jpg)' })
      expect(items).toHaveLength(1)
    })

    it('waits for the next connection when the server cannot be reached', async () => {
      const { items } = await sent(null)
      await expect(pageActorChanged(rebasedPage)).rejects.toThrow()
      reopenGate()
      await uploadGate()
      expect(items).toHaveLength(3)
      expect(items[2]![0]!.documents).toEqual([named])
    })

    it('does not stand in the way of other files when the server refuses it for good', async () => {
      let refuse = false
      const calls: string[][] = []
      fakeServer({
        register: (request) => {
          const body = JSON.parse(String(request.body)) as { items: ReservationItem[] }
          calls.push(body.items.map((item) => item.reservationId))
          if (refuse) return json({ message: 'items[0]: invalid' }, 400)
          return json({
            results: [{ reservationId: 'r-1', state: 'done', path: 'Kitchen/x.jpg', id: 'r-1' }],
          })
        },
      })
      await stage('r-1', bytes(10), documents)
      await registerStaged()
      refuse = true
      await pageActorChanged(rebasedPage)
      await uploadGate()
      expect(calls).toEqual([['r-1'], ['r-1']])
    })

    it('is registered for the newest actor when a registration with the one before runs', async () => {
      const seen: (string | undefined)[][] = []
      let changed: Promise<void> | undefined
      fakeServer({
        register: async (request) => {
          const { items } = JSON.parse(String(request.body)) as { items: ReservationItem[] }
          seen.push(items[0]!.documents!.map((d) => d.actorId))
          if (seen.length === 2) {
            changed = pageActorChanged({ ...rebasedPage, actorId: 'a-3' })
            await vi.waitUntil(() => JSON.stringify(localStorage).includes('a-3'))
          }
          return json({
            results: [{ reservationId: 'r-1', state: 'done', path: 'Kitchen/x.jpg', id: 'r-1' }],
          })
        },
      })
      await stage('r-1', bytes(10), documents)
      await registerStaged()
      await pageActorChanged(rebasedPage)
      await changed
      expect(seen).toEqual([['a-1'], ['a-2'], ['a-3']])
    })

    it('is registered again when the page changed while the answer was on its way', async () => {
      const seen: (string | undefined)[][] = []
      fakeServer({
        register: async (request) => {
          const { items } = JSON.parse(String(request.body)) as { items: ReservationItem[] }
          seen.push(items[0]!.documents!.map((d) => d.actorId))
          // another tab: this one only sees the record
          if (seen.length === 1)
            await uploadQueue().patch('r-1', { documents: [{ ...documents[0]!, actorId: 'a-2' }] })
          return json({
            results: [{ reservationId: 'r-1', state: 'done', path: 'Kitchen/x.jpg', id: 'r-1' }],
          })
        },
      })
      await stage('r-1', bytes(10), documents)
      await registerStaged()
      expect(seen).toEqual([['a-1'], ['a-2']])
    })

    /** The record as a tab leaves it that closes right after it marked the file as done. */
    async function markedDone() {
      await stage('r-1', bytes(10), documents)
      const linked = [{ id: 'd-2', actorId: 'b-2', path: 'Garden/index.md' }]
      await uploadQueue().patch('r-1', {
        state: 'done',
        finalPath: 'Kitchen/photo-2.jpg',
        namedAt: Date.now(),
        linked,
      })
      return linked
    }

    it('keeps its links when the tab closed right after it was done', async () => {
      const linked = await markedDone()
      await cleanUpUploads()
      expect(await uploadQueue().get('r-1')).toBeUndefined()
      expect(dueItems()).toMatchObject([{ reservationId: 'r-1', due: [...documents, ...linked] }])
    })

    it('has its links noted before anything else happens after it was done', async () => {
      fakeServer({
        register: () =>
          json({
            results: [{ reservationId: 'r-1', state: 'done', path: 'Kitchen/x.jpg', id: 'r-1' }],
          }),
      })
      await stage('r-1', bytes(10), documents)
      const linked = [{ id: 'd-2', actorId: 'b-2', path: 'Garden/index.md' }]
      await uploadQueue().patch('r-1', { linked })
      let noted: ReturnType<typeof dueItems> | undefined
      const blob = vi.spyOn(uploadQueue(), 'blob').mockImplementation(() => {
        noted = dueItems()
        return Promise.resolve(undefined)
      })
      await registerStaged()
      blob.mockRestore()
      expect(noted).toMatchObject([{ reservationId: 'r-1', due: linked }])
    })

    it('is found by the rebase of another tab right after it was done', async () => {
      const { server } = fakeServer({
        register: (request) => {
          const { items } = JSON.parse(String(request.body)) as { items: ReservationItem[] }
          server.registered.push(items)
          return json({ results: [{ reservationId: 'r-1', state: 'done', id: 'r-1' }] })
        },
      })
      await markedDone()
      await pageActorChanged(rebasedPage)
      expect(server.registered.map((items) => items[0]!.documents)).toEqual([[named]])
    })

    it('is given up again when the server had forgotten it', async () => {
      const { mock } = await sent({ state: 'registered', path: 'Kitchen/photo.jpg', id: 'r-1' })
      await pageActorChanged(rebasedPage)
      expect(mock.requests.at(-1)!.method).toBe('DELETE')
      const calls = mock.requests.length
      await pageActorChanged({ ...rebasedPage, actorId: 'a-3' })
      expect(mock.requests).toHaveLength(calls)
    })
  })

  it('names the new actor of a page that changed while the last bytes went', async () => {
    const items: ReservationItem[][] = []
    let changed: Promise<void> | undefined
    fakeServer({
      register: (request) => {
        const body = JSON.parse(String(request.body)) as { items: ReservationItem[] }
        items.push(body.items)
        return json({
          results: body.items.map(({ reservationId, path }) => ({
            reservationId,
            state: items.length > 1 ? 'done' : 'registered',
            path: path.replace('.jpg', '-2.jpg'),
            id: reservationId,
            received: 0,
          })),
        })
      },
      put: () => {
        changed = uploadQueue()
          .patch('r-1', (r) => ({
            documents: r.documents.map((d) => ({ ...d, actorId: 'a-2' })),
          }))
          .then(() => undefined)
        const resource = { type: 'resource', id: 'r-1', name: 'photo-2.jpg', filesize: 10 }
        return json({ ...resource, path: 'Kitchen/photo-2.jpg', modtime: '' }, 201)
      },
    })
    await stage('r-1', bytes(10), [{ id: 'd-1', actorId: 'a-1', path: 'Garden/index.md' }])
    // the same run tells the server: nothing else may connect or register for a long time
    await runUploads()
    await changed
    expect(items).toHaveLength(2)
    expect(items[1]![0]!.documents).toMatchObject([{ id: 'd-1', actorId: 'a-2' }])
  })

  it('keeps a refused file refused, and names the new actor when it is tried again', async () => {
    const { server } = fakeServer()
    await stage('r-1', bytes(10), [{ id: 'd-1', actorId: 'a-1', path: 'Kitchen/index.md' }])
    await uploadQueue().patch('r-1', { state: 'rejected', reason: 'quota' })
    await pageActorChanged({ id: 'd-1', actorId: 'a-2', text: '', paths: [] })
    expect(server.registered).toEqual([])
    expect((await uploadQueue().get('r-1'))!.state).toBe('rejected')
    await retryUpload('r-1')
    await registerStaged()
    expect(server.registered[0]![0]!.documents).toMatchObject([{ id: 'd-1', actorId: 'a-2' }])
  })

  it('tries again later when the server fails on the new actor, without a message', async () => {
    const calls: string[] = []
    fakeServer({
      register: (request) => {
        const { items } = JSON.parse(String(request.body)) as { items: ReservationItem[] }
        calls.push(items[0]!.reservationId)
        if (calls.length === 2) return json({ message: 'broken' }, 500)
        return json({
          results: [{ reservationId: 'r-1', state: 'done', path: 'Kitchen/x.jpg', id: 'r-1' }],
        })
      },
    })
    await stage('r-1', bytes(10), [{ id: 'd-1', actorId: 'a-1', path: 'Kitchen/index.md' }])
    await registerStaged()
    const page = {
      id: 'd-1',
      actorId: 'a-2',
      text: '![](photo.jpg)',
      paths: ['Kitchen/index.md'],
      typedAt: 1,
    }
    await expect(pageActorChanged(page)).rejects.toThrow('broken')
    const registrationFailed = vi.fn()
    calls.splice(1)
    expect(await runUploads({ registrationFailed })).toBe('failed')
    expect(registrationFailed).not.toHaveBeenCalled()
    expect(await runUploads()).toBe('finished')
    expect(calls).toHaveLength(3)
  })

  it('names the new actor of a page that changed while the file was registered', async () => {
    let changed: Promise<void> | undefined
    const { server } = fakeServer({
      beforeAnswer: async () => {
        if (changed) return
        // the registration with the old actor is on its way
        changed = pageActorChanged({ id: 'd-1', actorId: 'a-2', text: '', paths: [] })
        await vi.waitFor(async () =>
          expect((await uploadQueue().get('r-1'))!.documents[0]!.actorId).toBe('a-2'),
        )
      },
    })
    await stage('r-1', bytes(10), [{ id: 'd-1', actorId: 'a-1', path: 'Garden/index.md' }])
    expect(await runUploads()).toBe('finished')
    await changed
    expect(server.registered[0]![0]!.documents).toMatchObject([{ id: 'd-1', actorId: 'a-1' }])
    expect(server.registered[1]![0]!.documents).toMatchObject([{ id: 'd-1', actorId: 'a-2' }])
    // and it was sent
    expect(await uploadQueue().get('r-1')).toBeUndefined()
  })

  it('tries a rejected file again from the start', async () => {
    fakeServer({ put: () => json({ message: 'blocked', details: { reason: 'blocked' } }, 409) })
    await stage()
    await runUploads()
    await retryUpload('r-1')
    expect((await ownUploads())[0]).toMatchObject({
      state: 'staged',
      received: 0,
      reason: undefined,
    })
  })

  it('cancels offline too: the file leaves this browser', async () => {
    const { mock } = fakeServer()
    await stage()
    await uploadGate()
    setApiClient(
      new ApiClient({
        baseUrl: 'http://b',
        fetchFn: () => Promise.reject(new TypeError('offline')),
      }),
    )
    const record = (await ownUploads())[0]!
    await cancelUpload('r-1')
    expect(await uploadQueue().get('r-1')).toMatchObject({
      state: 'cancelled',
      cancel: 'owner',
      sha256: '',
    })
    expect(await uploadQueue().blob(record.sha256)).toBeUndefined()
    expect(mock.requests.filter((r) => r.method === 'DELETE')).toEqual([])
    expect(await ownUploads()).toEqual([])

    // Back online, the next run tells the server first and then forgets the file.
    setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
    await runUploads()
    expect(mock.requests.filter((r) => r.method === 'DELETE').map((r) => r.url)).toEqual([
      'http://b/reservations/r-1/',
    ])
    expect(await uploadQueue().get('r-1')).toBeUndefined()
  })

  it('refuses an empty file: the server would refuse the whole registration', async () => {
    fakeServer()
    await expect(stage('r-1', bytes(0))).rejects.toThrow('empty')
    expect(await uploadQueue().all()).toEqual([])
  })

  it('still sends the registered files when the server refuses the registration', async () => {
    const { mock, server } = fakeServer()
    await stage('r-1')
    await uploadGate()
    // an empty file of an older version: rejected here, it never reaches the server
    await uploadQueue().put({
      ...(await uploadQueue().get('r-1'))!,
      reservationId: 'r-0',
      size: 0,
      state: 'staged',
    })
    await stage('r-2', bytes(3))
    const refuse = vi.fn(() => json({ message: 'items[0]: invalid' }, 400))
    setApiClient(
      new ApiClient({
        baseUrl: 'http://b',
        fetchFn: (input, init) =>
          init?.method === 'POST' ? Promise.resolve(refuse()) : mock.fetchFn(input, init),
      }),
    )
    const failed: unknown[] = []
    expect(await runUploads({ registrationFailed: (error) => failed.push(error) })).toBe('failed')
    expect(failed).toHaveLength(1)
    expect(refuse).toHaveBeenCalledTimes(1)
    expect(server.ranges).toEqual(['bytes 0-9/10'])
    expect(await uploadQueue().get('r-1')).toBeUndefined()
    expect(await uploadQueue().get('r-2')).toMatchObject({ state: 'staged' })
    expect(await uploadQueue().get('r-0')).toMatchObject({ state: 'rejected', reason: 'empty' })
  })

  it('stops sending at once when the file is cancelled during a chunk', async () => {
    const { mock, server } = fakeServer()
    await stage()
    await uploadGate()
    let started = false
    setApiClient(
      new ApiClient({
        baseUrl: 'http://b',
        fetchFn: (input, init) => {
          if (init?.method !== 'PUT') return mock.fetchFn(input, init)
          started = true
          return new Promise((_, reject) =>
            init.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
          )
        },
      }),
    )
    const run = runUploads()
    await vi.waitFor(() => expect(started).toBe(true))
    await cancelUpload('r-1')
    expect(await run).toBe('finished')
    // not registered again, and the server heard of it
    expect(server.registered).toHaveLength(1)
    expect(mock.requests.filter((r) => r.method === 'DELETE')).toHaveLength(1)
    expect(await uploadQueue().get('r-1')).toBeUndefined()
  })

  it('keeps a file cancelled when the answer of its registration comes after', async () => {
    let answer: () => void = () => undefined
    const { mock } = fakeServer({
      register: (request) =>
        new Promise<Response>((resolve) => {
          const body = JSON.parse(String(request.body)) as { items: { reservationId: string }[] }
          answer = () =>
            resolve(
              json({
                results: body.items.map((item) => ({
                  reservationId: item.reservationId,
                  state: 'registered',
                  received: 0,
                })),
              }),
            )
        }),
    })
    await stage()
    const registering = registerStaged()
    await vi.waitFor(() => expect(mock.requests).toHaveLength(1))
    // the server is busy: the cancel waits as a tombstone
    setApiClient(
      new ApiClient({
        baseUrl: 'http://b',
        fetchFn: (input, init) =>
          init?.method === 'DELETE'
            ? Promise.resolve(json({ message: 'busy' }, 503))
            : mock.fetchFn(input, init),
      }),
    )
    await cancelUpload('r-1')
    answer()
    await registering
    expect(await uploadQueue().get('r-1')).toMatchObject({ state: 'cancelled', cancel: 'owner' })
  })

  describe('bytes that only one tab holds', () => {
    let uninstall = () => undefined as void
    afterEach(() => uninstall())

    const putOtherTabs = async () => {
      const now = Date.now()
      await uploadQueue().put({
        reservationId: 'r-2',
        type: 'resource',
        path: 'Kitchen/photo.jpg',
        sha256: 'not-here',
        size: 10,
        mimeType: 'image/jpeg',
        mode: 'create',
        documents: [],
        owner: currentOwner(),
        state: 'registered',
        memoryTab: 'other-tab',
        received: 0,
        createdAt: now,
        updatedAt: now,
      })
    }

    it('are left to their tab while it is open, and lost once it closed', async () => {
      const { mock } = fakeServer()
      const installed = installLocks()
      uninstall = installed.uninstall
      await putOtherTabs()
      const release = installed.locks.hold('mkdocseditor-tab-other-tab')
      expect(await runUploads()).toBe('finished')
      expect(await uploadQueue().get('r-2')).toMatchObject({ state: 'registered' })
      expect(mock.requests.filter((r) => r.method === 'PUT')).toEqual([])
      release()
      expect(await runUploads()).toBe('finished')
      expect(await uploadQueue().get('r-2')).toMatchObject({ state: 'rejected', reason: 'lost' })
    })

    it('are sent by their tab while another tab runs the uploads', async () => {
      const { server } = fakeServer()
      await stage()
      await uploadGate()
      expect((await uploadQueue().get('r-1'))!.memoryTab).toBe(TAB_ID)
      await putOtherTabs()
      const installed = installLocks()
      uninstall = installed.uninstall
      installed.locks.hold('mkdocseditor-upload-runner')
      expect(await runUploads()).toBe('busy')
      expect(server.ranges).toEqual(['bytes 0-9/10'])
      expect(await uploadQueue().get('r-1')).toBeUndefined()
      // the other tab's file is not this tab's to send or to give up
      expect(await uploadQueue().get('r-2')).toMatchObject({ state: 'registered' })
    })
  })

  it('cancels the files of other accounts with their hash', async () => {
    const now = Date.now()
    const other = (reservationId: string, server = currentOwner().server): StagedUpload => ({
      reservationId,
      type: 'resource',
      path: 'x.jpg',
      sha256: `sha-${reservationId}`,
      size: 1,
      mimeType: 'image/jpeg',
      mode: 'create',
      documents: [],
      owner: { server, account: 'anna' },
      state: 'registered',
      createdAt: now,
      updatedAt: now,
    })
    let forbidden = true
    const mock = createFetchMock({
      'DELETE /reservations/r-2/': () => new Response(null, { status: 204 }),
      'DELETE /reservations/r-3/': () =>
        forbidden ? json({ message: 'readers may not' }, 403) : new Response(null, { status: 204 }),
    })
    setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
    for (const record of [other('r-2'), other('r-3'), other('r-4', 'http://elsewhere')])
      await uploadQueue().put(record)
    await discardUploads(await uploadQueue().all())
    expect(mock.requests.map((r) => r.url).sort()).toEqual([
      'http://b/reservations/r-2/?sha256=sha-r-2',
      'http://b/reservations/r-3/?sha256=sha-r-3',
    ])
    // another server's file just leaves; a refused one waits for the next run
    expect(await uploadQueue().get('r-4')).toBeUndefined()
    expect(await uploadQueue().get('r-2')).toBeUndefined()
    expect(await uploadQueue().get('r-3')).toMatchObject({
      state: 'cancelled',
      cancel: 'hash',
      cancelHash: 'sha-r-3',
      sha256: '',
    })
    forbidden = false
    expect(await runUploads()).toBe('finished')
    expect(await uploadQueue().all()).toEqual([])
  })

  it('registers a file under a new id when its old one belongs to another account', async () => {
    const { mock } = fakeServer()
    await stage()
    await uploadQueue().patch('r-1', { state: 'rejected', reason: 'foreign-reservation' })
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('r-2-0000-0000-0000-000000000000')
    await retryUpload('r-1')
    vi.restoreAllMocks()
    expect(await uploadQueue().get('r-1')).toBeUndefined()
    const copy = await uploadQueue().get('r-2-0000-0000-0000-000000000000')
    expect(copy).toMatchObject({ state: 'staged', reason: undefined })
    expect(await uploadQueue().blob(copy!.sha256)).toBeDefined()
    // not this account's registration: nothing to cancel
    expect(mock.requests.filter((r) => r.method === 'DELETE')).toEqual([])
  })

  it('registers changed bytes under a new id and cancels the old registration', async () => {
    const { mock } = fakeServer()
    await stage()
    await uploadQueue().patch('r-1', { state: 'rejected', reason: 'changed' })
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('r-2' as ReturnType<typeof crypto.randomUUID>)
    await retryUpload('r-1')
    vi.restoreAllMocks()
    expect(mock.requests.filter((r) => r.method === 'DELETE').map((r) => r.url)).toEqual([
      'http://b/reservations/r-1/',
    ])
    expect(await uploadQueue().get('r-1')).toBeUndefined()
    const copy = await uploadQueue().get('r-2')
    expect(await uploadQueue().blob(copy!.sha256)).toBeDefined()
  })

  it('drops files the server finished whose removal was cut short', async () => {
    fakeServer()
    await stage('r-1')
    await stage('r-2', bytes(3))
    await uploadQueue().patch('r-1', { state: 'done' })
    await cleanUpUploads()
    expect((await uploadQueue().all()).map((r) => r.reservationId)).toEqual(['r-2'])
  })

  it('counts a chunk as taken when the answer lacks Reservation-Received', async () => {
    const size = CHUNK_BYTES + 100
    const { server } = fakeServer({
      put: (request, id) => {
        if (!request.headers.get('Content-Range')!.startsWith('bytes 0-')) return undefined
        server.received.set(id, CHUNK_BYTES)
        return new Response(null, { status: 204 })
      },
    })
    await stage('r-big', bytes(size))
    expect(await runUploads()).toBe('finished')
    expect(server.ranges).toEqual([
      `bytes 0-${CHUNK_BYTES - 1}/${size}`,
      `bytes ${CHUNK_BYTES}-${size - 1}/${size}`,
    ])
  })

  it('stages a file again under a new id when the server says its id is another account’s', async () => {
    let refused = false
    const { server } = fakeServer({
      put: (_, id) => {
        if (id !== 'r-1' || refused) return undefined
        refused = true
        return json({ message: 'not yours', details: { reason: 'foreign-reservation' } }, 403)
      },
    })
    await stage()
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('r-2' as ReturnType<typeof crypto.randomUUID>)
    expect(await runUploads()).toBe('finished')
    vi.restoreAllMocks()
    // registered again as r-2 and sent; nothing of r-1 is cancelled, it is not this account's
    expect(server.registered.map((items) => items.map((i) => i.reservationId))).toEqual([
      ['r-1'],
      ['r-2'],
    ])
    expect(server.received.get('r-2')).toBe(10)
    expect(await uploadQueue().all()).toEqual([])
  })

  it('stages a file again when its registration names another account', async () => {
    let first = true
    const { server } = fakeServer({
      register: (request) => {
        const body = JSON.parse(String(request.body)) as {
          items: { reservationId: string; path: string }[]
        }
        server.registered.push(body.items)
        const refuse = first
        first = false
        return json({
          results: body.items.map((item) =>
            refuse
              ? {
                  reservationId: item.reservationId,
                  state: 'rejected',
                  reason: 'foreign-reservation',
                }
              : {
                  reservationId: item.reservationId,
                  state: 'registered',
                  path: item.path,
                  received: 0,
                },
          ),
        })
      },
    })
    await stage()
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('r-2' as ReturnType<typeof crypto.randomUUID>)
    expect(await runUploads()).toBe('finished')
    vi.restoreAllMocks()
    expect(server.registered).toHaveLength(2)
    expect(server.received.get('r-2')).toBe(10)
    expect(await uploadQueue().all()).toEqual([])
  })

  it('keeps a file the server refuses as malformed, with the field it names', async () => {
    fakeServer({
      register: (request) => {
        const body = JSON.parse(String(request.body)) as { items: { reservationId: string }[] }
        return json({
          results: body.items.map((item) => ({
            reservationId: item.reservationId,
            state: 'rejected',
            reason: 'invalid',
            field: 'mimeType',
            message: 'mimeType has control characters',
          })),
        })
      },
    })
    await stage()
    expect(await runUploads()).toBe('finished')
    expect(await uploadQueue().get('r-1')).toMatchObject({
      state: 'rejected',
      reason: 'invalid',
      message: 'mimeType',
    })
  })

  it('drops a cancel the server refuses as another account’s upload', async () => {
    const { mock } = fakeServer()
    await stage()
    setApiClient(
      new ApiClient({
        baseUrl: 'http://b',
        fetchFn: (input, init) =>
          init?.method === 'DELETE'
            ? Promise.resolve(
                json({ message: 'not yours', details: { reason: 'foreign-reservation' } }, 403),
              )
            : mock.fetchFn(input, init),
      }),
    )
    await cancelUpload('r-1')
    expect(await uploadQueue().get('r-1')).toBeUndefined()
  })

  it('tells when a file arrived although it was cancelled during its last chunk', async () => {
    const { mock } = fakeServer({
      put: () => {
        // the cancel lands after the server took the file, before its answer is handled
        void uploadQueue().patch('r-1', { state: 'cancelled', cancel: 'owner', sha256: '' })
        return undefined
      },
    })
    const heard: boolean[] = []
    const off = onUploads({
      done: (_record, _resource, _blob, afterCancel) => heard.push(afterCancel),
    })
    await stage()
    expect(await runUploads()).toBe('finished')
    off()
    expect(heard).toEqual([true])
    expect(await uploadQueue().get('r-1')).toBeUndefined()
    // nothing left to cancel on the server
    expect(mock.requests.filter((r) => r.method === 'DELETE')).toEqual([])
  })

  it('keeps a cancel through an outage, and drops it only after a month', async () => {
    const { mock } = fakeServer()
    await stage()
    setApiClient(
      new ApiClient({
        baseUrl: 'http://b',
        fetchFn: (input, init) =>
          init?.method === 'DELETE'
            ? Promise.resolve(json({ message: 'busy' }, 503))
            : mock.fetchFn(input, init),
      }),
    )
    await cancelUpload('r-1')
    for (let i = 0; i < 25; i++) await runUploads()
    // a busy server uses up nothing
    expect(await uploadQueue().get('r-1')).toMatchObject({ state: 'cancelled', cancelFailures: 0 })
    await uploadQueue().patch('r-1', { cancelledAt: Date.now() - 31 * 24 * 60 * 60 * 1000 })
    expect(await runUploads()).toBe('finished')
    expect(await uploadQueue().get('r-1')).toBeUndefined()
  })

  it.each([
    ['a session that ended', 401, {}, true],
    ['a timeout', 408, {}, true],
    ['a 404 of a proxy', 404, { message: '404 page not found' }, true],
    ['a file the server does not know', 404, { code: 'not-found' }, false],
    ['a request it does not understand', 400, {}, false],
  ])('a cancel answered with %s (%i)', async (_, status, body, kept) => {
    const { mock } = fakeServer()
    await stage()
    setApiClient(
      new ApiClient({
        baseUrl: 'http://b',
        fetchFn: (input, init) =>
          init?.method === 'DELETE'
            ? Promise.resolve(json(body, status))
            : mock.fetchFn(input, init),
      }),
    )
    await cancelUpload('r-1')
    for (let i = 0; i < 25; i++) await runUploads()
    expect((await uploadQueue().get('r-1'))?.state).toBe(kept ? 'cancelled' : undefined)
  })

  it('drops a cancel the server refuses twenty times', async () => {
    const { mock } = fakeServer()
    await stage()
    setApiClient(
      new ApiClient({
        baseUrl: 'http://b',
        fetchFn: (input, init) =>
          init?.method === 'DELETE'
            ? Promise.resolve(json({ message: 'readers may not' }, 403))
            : mock.fetchFn(input, init),
      }),
    )
    await cancelUpload('r-1')
    expect(await uploadQueue().get('r-1')).toMatchObject({ cancelFailures: 1 })
    for (let i = 0; i < 18; i++) await runUploads()
    expect(await uploadQueue().get('r-1')).toMatchObject({ cancelFailures: 19 })
    await runUploads()
    expect(await uploadQueue().get('r-1')).toBeUndefined()
  })

  it('sends a file another tab gave up for lost while this tab still has its bytes', async () => {
    const { server } = fakeServer()
    await stage()
    expect((await uploadQueue().get('r-1'))!.memoryTab).toBe(TAB_ID)
    // another tab could not tell this one was open
    await uploadQueue().patch('r-1', { state: 'rejected', reason: 'lost', message: 'gone' })
    expect(await runUploads()).toBe('finished')
    expect(server.received.get('r-1')).toBe(10)
    expect(await uploadQueue().get('r-1')).toBeUndefined()
  })

  describe('replace', () => {
    const KEPT = {
      id: 'theirs',
      path: 'Kitchen/photo.jpg',
      sha256: 'c'.repeat(64),
      size: 99,
      modtime: '2026-12-21T09:00:00Z',
      changedBy: { name: 'Bob', email: 'bob@example.com', username: 'bob' },
    }

    async function stageReplace(blob = bytes(10)) {
      return (
        await stageFile({
          reservationId: 'r-1',
          blob,
          path: 'Kitchen/photo.jpg',
          mimeType: blob.type,
          documents: [{ id: 'd-1', actorId: 'a' }],
          // the server answers the replaced file's id at the end (`final-<reservationId>` here)
          replace: { replaces: 'final-r-1', base: 'b'.repeat(64) },
        })
      ).record
    }

    it('registers a new version with its base and without links, and drops it once there', async () => {
      const { server } = fakeServer()
      const record = await stageReplace()
      expect(record).toMatchObject({ mode: 'replace', replaces: 'final-r-1', documents: [] })
      expect(await runUploads()).toBe('finished')
      const item = server.registered[0]![0] as Record<string, unknown>
      expect(item.mode).toBe('replace')
      expect(item.base).toEqual({ sha256: 'b'.repeat(64) })
      expect(item.documents).toBeUndefined()
      // how it ended: asked once more after the last chunk
      expect(server.registered).toHaveLength(2)
      expect(await uploadQueue().get('r-1')).toBeUndefined()
    })

    it('replaces a file that moved meanwhile without a notice: it is the same file', async () => {
      const { server } = fakeServer({
        register: (request) => {
          const body = JSON.parse(String(request.body)) as {
            items: { reservationId: string; path: string }[]
          }
          server.registered.push(body.items)
          return json({
            results: body.items.map((item) => ({
              reservationId: item.reservationId,
              state: 'registered',
              path: 'Pantry/photo.jpg',
              id: 'final-r-1',
              renamed: true,
              received: server.received.get(item.reservationId) ?? 0,
            })),
          })
        },
      })
      await stageReplace()
      expect(await runUploads()).toBe('finished')
      expect(await replaceNotices()).toEqual([])
      expect(await uploadQueue().get('r-1')).toBeUndefined()
    })

    it('keeps both: the record stays with its notice and bytes, and "use mine" replaces again', async () => {
      let calls = 0
      const { server } = fakeServer({
        register: (request) => {
          const body = JSON.parse(String(request.body)) as {
            items: { reservationId: string; path: string }[]
          }
          server.registered.push(body.items)
          calls++
          return json({
            results: body.items.map((item) => ({
              reservationId: item.reservationId,
              state: calls === 1 ? 'registered' : 'done',
              path: 'Kitchen/photo-2.jpg',
              id: 'mine',
              renamed: true,
              received: 0,
              keptBoth: KEPT,
            })),
          })
        },
      })
      const record = await stageReplace()
      expect(await runUploads()).toBe('finished')
      const [notice] = await replaceNotices()
      expect(notice).toMatchObject({ state: 'done', notice: 'kept-both', keptBoth: KEPT })
      expect(await uploadQueue().blob(record.sha256)).toBeDefined()

      expect(await useMineInPages('r-1')).toBe(true)
      const again = (await ownUploads())[0]!
      expect(again).toMatchObject({
        state: 'staged',
        mode: 'replace',
        path: KEPT.path,
        base: { sha256: KEPT.sha256 },
        replaces: 'theirs',
        // the copy the server made of it: the file of the last chunk's answer
        thenDelete: { id: 'final-r-1', sha256: record.sha256 },
      })
      expect(await uploadQueue().get('r-1')).toBeUndefined()
      expect(await uploadQueue().blob(record.sha256)).toBeDefined()
    })

    const COPY = { id: 'mine', path: 'Kitchen/photo-2.jpg', sha256: 'd'.repeat(64) }

    function stageUseMine() {
      return stageFile({
        reservationId: 'r-2',
        blob: bytes(10),
        path: 'Kitchen/photo.jpg',
        mimeType: 'image/jpeg',
        replace: { replaces: 'final-r-2', base: 'c'.repeat(64), thenDelete: COPY },
      })
    }

    it('queues the delete of the earlier copy once the new version is there, once', async () => {
      setDeleteQueue(memoryDeleteQueue())
      fakeServer()
      await stageUseMine()
      const told: string[] = []
      const off = onReplaced((r) => told.push(r.thenDelete!.id))
      expect(await runUploads()).toBe('finished')
      off()
      expect(told).toEqual(['mine'])
      const deletes = await deleteQueue().all()
      expect(deletes).toHaveLength(1)
      // the pages of the first look are the user's: "Use mine" covers them
      expect(deletes[0]).toMatchObject({
        resourceId: 'mine',
        sha256: COPY.sha256,
        backlinks: null,
        confirmFirstLook: true,
      })
      // a start after a crash before the record went does not lose it, nor send it twice for long
      await cleanUpUploads()
      expect(await deleteQueue().all()).toHaveLength(1)
      setDeleteQueue(null)
    })

    it('queues the delete of the earlier copy also when the file changed again', async () => {
      setDeleteQueue(memoryDeleteQueue())
      const { server } = fakeServer({
        register: (request) => {
          const body = JSON.parse(String(request.body)) as {
            items: { reservationId: string; path: string }[]
          }
          server.registered.push(body.items)
          return json({
            results: body.items.map((item) => ({
              reservationId: item.reservationId,
              state: 'registered',
              path: 'Kitchen/photo-3.jpg',
              id: 'mine-again',
              received: server.received.get(item.reservationId) ?? 0,
              keptBoth: KEPT,
            })),
          })
        },
      })
      await stageUseMine()
      expect(await runUploads()).toBe('finished')
      expect((await replaceNotices())[0]).toMatchObject({ notice: 'kept-both' })
      expect((await deleteQueue().all()).map((d) => d.resourceId)).toEqual(['mine'])
      setDeleteQueue(null)
    })

    it('takes the pages the notice showed as the copy’s links', async () => {
      setDeleteQueue(memoryDeleteQueue())
      fakeServer()
      await stageFile({
        reservationId: 'r-2',
        blob: bytes(10),
        path: 'Kitchen/photo.jpg',
        mimeType: 'image/jpeg',
        replace: {
          replaces: 'final-r-2',
          base: 'c'.repeat(64),
          thenDelete: { ...COPY, backlinks: ['p-1'] },
        },
      })
      expect(await runUploads()).toBe('finished')
      const [queued] = await deleteQueue().all()
      expect(queued).toMatchObject({ resourceId: 'mine', backlinks: ['p-1'] })
      expect(queued!.confirmFirstLook).toBeUndefined()
      setDeleteQueue(null)
    })

    it('a start leaves the finished replaces of other accounts alone', async () => {
      setDeleteQueue(memoryDeleteQueue())
      await stageUseMine()
      await uploadQueue().patch('r-2', {
        state: 'done',
        owner: { ...currentOwner(), account: 'someone-else' },
      })
      await cleanUpUploads()
      expect(await deleteQueue().all()).toEqual([])
      expect(await uploadQueue().get('r-2')).toMatchObject({ thenDelete: COPY })
      setDeleteQueue(null)
    })

    it('a start queues the copy delete a closed tab left', async () => {
      setDeleteQueue(memoryDeleteQueue())
      await stageUseMine()
      await uploadQueue().patch('r-2', { state: 'done' })
      await cleanUpUploads()
      expect((await deleteQueue().all()).map((d) => d.resourceId)).toEqual(['mine'])
      expect(await uploadQueue().get('r-2')).toBeUndefined()
      setDeleteQueue(null)
    })

    it('closing the notice drops the record and its bytes', async () => {
      const record = await stageReplace()
      await uploadQueue().patch('r-1', { state: 'done', notice: 'recreated' })
      await cleanUpUploads()
      expect(await uploadQueue().get('r-1')).toBeDefined()
      await closeReplaceNotice('r-1')
      expect(await uploadQueue().get('r-1')).toBeUndefined()
      expect(await uploadQueue().blob(record.sha256)).toBeUndefined()
    })
  })
})
