import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { ResourceModel } from '@/api'
import { createFetchMock, json } from '@/test/fetchMock'
import type { RecordedRequest } from '@/test/fetchMock'

import { setUploadQueue, uploadQueue } from './uploadQueue'
import type { StagedUpload } from './uploadQueue'
import {
  CHUNK_BYTES,
  cancelUpload,
  currentOwner,
  onUploads,
  ownUploads,
  pageActorChanged,
  registerStaged,
  reopenGate,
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
    put?: (request: RecordedRequest, id: string) => Response | undefined
  } = {},
) {
  const server: FakeServer = { received: new Map(), ranges: [], registered: [] }
  const register: Handler = (request) => {
    const body = JSON.parse(String(request.body)) as {
      items: { reservationId: string; path: string; documents?: unknown[] }[]
    }
    server.registered.push(body.items)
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
    const special = options.put?.(request, id)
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
) {
  return (
    await stageFile({
      reservationId,
      blob,
      path: 'Kitchen/photo.jpg',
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
  afterEach(() => setUploadQueue(null))

  it('registers a staged file with its page, sends it and drops it only when done', async () => {
    const { server } = fakeServer()
    const finished: [StagedUpload, ResourceModel | null][] = []
    const off = onUploads({ done: (record, resource) => finished.push([record, resource]) })
    const documents = [
      {
        id: 'd-1',
        epoch: 'e-1',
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

    it('opens after its time without an answer, then stays open until the network changes', async () => {
      let answer: (response: Response) => void = () => undefined
      const { mock } = fakeServer({
        register: () => new Promise<Response>((resolve) => (answer = resolve)),
      })
      await stage()
      await uploadGate(20)
      expect(mock.requests).toHaveLength(1)
      // the registration still hangs: further connects do not wait for it
      await uploadGate(20)
      expect(mock.requests).toHaveLength(1)
      expect((await ownUploads())[0]!.state).toBe('staged')
      answer(json({ message: 'late' }, 500))
      await expect(registerStaged()).rejects.toThrow('late')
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

  it('registers the files of a page again when its session has a new actor', async () => {
    fakeServer()
    const documents = [{ id: 'd-1', epoch: 'e-1', actorId: 'a-1', path: 'Kitchen/index.md' }]
    await stage('r-1', bytes(10), documents)
    await uploadGate()
    await pageActorChanged('d-1', 'a-2', 'e-2')
    const [record] = await ownUploads()
    expect(record!.state).toBe('staged')
    expect(record!.documents).toEqual([{ ...documents[0], actorId: 'a-2', epoch: 'e-2' }])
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
    expect(await uploadQueue().get('r-1')).toBeUndefined()
    expect(await uploadQueue().blob(record.sha256)).toBeUndefined()
    expect(mock.requests.filter((r) => r.method === 'DELETE')).toEqual([])
  })
})
