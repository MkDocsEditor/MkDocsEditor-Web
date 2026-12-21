import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { Blob as NodeBlob } from 'node:buffer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installLocks } from '@/test/locks'

import { idbDatabase } from './idb'
import { TAB_ID, indexedDbUploadQueue, tabAlive } from './uploadQueue'
import type { StagedUpload } from './uploadQueue'

// jsdom's Blob does not survive structured cloning; Node's does, as in a browser
const bytes = (size: number) => new NodeBlob([new Uint8Array(size)]) as unknown as Blob

function record(reservationId: string, sha256 = 'sha-a'): StagedUpload {
  const now = Date.now()
  return {
    reservationId,
    type: 'resource',
    path: `Kitchen/${reservationId}.jpg`,
    sha256,
    size: 3,
    mimeType: 'image/jpeg',
    mode: 'create',
    documents: [],
    owner: { server: 'http://b', account: '' },
    state: 'staged',
    createdAt: now,
    updatedAt: now,
  }
}

describe('upload queue in IndexedDB', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('stores a file with its bytes', async () => {
    const queue = indexedDbUploadQueue()
    expect(await queue.stage(record('r-1'), bytes(3))).toBe('stored')
    expect(await queue.get('r-1')).toMatchObject({ state: 'staged', sha256: 'sha-a' })
    expect((await queue.get('r-1'))!.memoryTab).toBeUndefined()
    expect((await queue.blob('sha-a'))?.size).toBe(3)
  })

  it('keeps bytes two files share until the last one goes', async () => {
    const queue = indexedDbUploadQueue()
    await queue.stage(record('r-1'), bytes(3))
    await queue.stage(record('r-2'), bytes(3))
    await queue.remove('r-1')
    expect(await queue.blob('sha-a')).toBeDefined()
    // a cancelled record keeps no hash: its bytes go with it
    expect(await queue.patch('r-2', { state: 'cancelled', sha256: '' })).toMatchObject({
      state: 'cancelled',
    })
    expect(await queue.blob('sha-a')).toBeUndefined()
  })

  it('keeps the bytes of a file staged while another with the same bytes finishes', async () => {
    const queue = indexedDbUploadQueue()
    await queue.stage(record('r-1'), bytes(3))
    await Promise.all([queue.remove('r-1'), queue.stage(record('r-2'), bytes(3))])
    expect(await queue.blob('sha-a')).toBeDefined()
    await Promise.all([queue.stage(record('r-3'), bytes(3)), queue.remove('r-2')])
    expect(await queue.blob('sha-a')).toBeDefined()
    expect((await queue.all()).map((r) => r.reservationId)).toEqual(['r-3'])
  })

  it('changes nothing for a record that is gone, or a change that declines', async () => {
    const queue = indexedDbUploadQueue()
    expect(await queue.patch('r-1', { state: 'registered' })).toBeUndefined()
    await queue.stage(record('r-1'), bytes(3))
    expect(await queue.patch('r-1', () => null)).toMatchObject({ state: 'staged' })
    expect(await queue.patch('r-1', (r) => ({ received: (r.received ?? 0) + 2 }))).toMatchObject({
      received: 2,
    })
  })

  describe('when the browser refuses the bytes', () => {
    beforeEach(() => {
      const put = IDBObjectStore.prototype.put
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey,
      ) {
        if (this.name === 'blobs') throw new DOMException('full', 'QuotaExceededError')
        return put.call(this, value, key)
      })
    })

    it('keeps them in this tab, and the record says so', async () => {
      const { uninstall } = installLocks()
      try {
        const queue = indexedDbUploadQueue()
        expect(await queue.stage(record('r-1'), bytes(3))).toBe('memory')
        expect(await queue.get('r-1')).toMatchObject({ memoryTab: TAB_ID })
        expect((await queue.blob('sha-a'))?.size).toBe(3)
        await queue.remove('r-1')
        expect(await queue.blob('sha-a')).toBeUndefined()
      } finally {
        uninstall()
      }
    })

    it('refuses the file when it may not stay in memory (offline)', async () => {
      const queue = indexedDbUploadQueue()
      await expect(queue.stage(record('r-1'), bytes(3), false)).rejects.toThrow('full')
      expect(await queue.all()).toEqual([])
    })
  })

  it('tells the other tabs of a change', async () => {
    const here = indexedDbUploadQueue()
    const there = indexedDbUploadQueue()
    const heardHere: boolean[] = []
    const heardThere: boolean[] = []
    here.onChange((remote) => heardHere.push(remote))
    there.onChange((remote) => heardThere.push(remote))
    await here.stage(record('r-1'), bytes(3))
    expect(heardHere).toEqual([false])
    await vi.waitFor(() => expect(heardThere).toEqual([true]))
    expect(await there.get('r-1')).toBeDefined()
  })
})

describe('IndexedDB connection', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
  })
  afterEach(() => vi.unstubAllGlobals())

  const upgrade = (database: IDBDatabase) => {
    if (!database.objectStoreNames.contains('s')) database.createObjectStore('s')
  }

  it('lets go when another tab wants a newer version', async () => {
    const { transact } = idbDatabase('db', 1, upgrade)
    await transact('s', 'readwrite', (store) => store.put('v', 'k'))
    const blocked = vi.fn()
    const newer = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('db', 2)
      request.onblocked = blocked
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    expect(blocked).not.toHaveBeenCalled()
    expect(newer.version).toBe(2)
    newer.close()
  })

  it('says when older tabs keep it waiting, and opens once they let go', async () => {
    const older = await new Promise<IDBDatabase>((resolve) => {
      const request = indexedDB.open('db', 1)
      request.onupgradeneeded = () => upgrade(request.result)
      request.onsuccess = () => resolve(request.result)
    })
    const blocked = vi.fn()
    const { transact } = idbDatabase('db', 2, upgrade, blocked)
    const write = transact('s', 'readwrite', (store) => store.put('v', 'k'))
    await vi.waitFor(() => expect(blocked).toHaveBeenCalled())
    older.close()
    await write
    expect(await transact('s', 'readonly', (store) => store.get('k'))).toBe('v')
  })
})

describe('tabAlive', () => {
  it('knows this tab, and other tabs by their lock', async () => {
    expect(await tabAlive(TAB_ID)).toBe(true)
    // without navigator.locks it cannot tell, and assumes so
    expect(await tabAlive('other')).toBe(true)
    const { locks, uninstall } = installLocks()
    try {
      expect(await tabAlive('other')).toBe(false)
      const release = locks.hold('mkdocseditor-tab-other')
      expect(await tabAlive('other')).toBe(true)
      release()
      expect(await tabAlive('other')).toBe(false)
    } finally {
      uninstall()
    }
  })
})
