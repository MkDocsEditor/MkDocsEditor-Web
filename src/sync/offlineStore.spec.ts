import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  accountStore,
  indexedDbStore,
  keptCopies,
  memoryStore,
  moveKeptCopies,
  refusedCopyId,
  unownedStore,
} from './offlineStore'
import type { StoredCopy } from './offlineStore'
import { installLocks } from '@/test/locks'

function copy(documentId: string): StoredCopy {
  return {
    documentId,
    epoch: 'e',
    actorId: 'a',
    bytes: new Uint8Array([1, 2]),
    serverHeads: [],
    savedAt: 0,
  }
}

describe('offline store', () => {
  it('keeps a copy of the bytes it was given', async () => {
    const store = memoryStore()
    const original = copy('d')
    await store.put(original)
    original.bytes[0] = 9
    expect((await store.get('d'))?.bytes[0]).toBe(1)
  })

  it('lets one holder claim a document at a time', async () => {
    const store = memoryStore()
    const release = await store.claim('d')
    expect(release).not.toBeNull()
    expect(await store.claim('d')).toBeNull()
    release?.()
    expect(await store.claim('d')).not.toBeNull()
  })

  it('keeps the copies and claims of accounts apart', async () => {
    const raw = memoryStore()
    const anna = accountStore(raw, 'anna')
    const ben = accountStore(raw, 'ben')
    await anna.put(copy('d'))
    expect((await anna.get('d'))?.documentId).toBe('d')
    expect(await ben.get('d')).toBeUndefined()
    expect(await ben.keys()).toEqual([])
    expect(await anna.claim('d')).not.toBeNull()
    expect(await ben.claim('d')).not.toBeNull()
  })

  it('escapes account ids, so one account cannot read into another', async () => {
    const raw = memoryStore()
    await accountStore(raw, 'a:b').put(copy('d'))
    expect(await accountStore(raw, 'a').get('b:d')).toBeUndefined()
  })

  it('does not list copies that were set aside', async () => {
    const raw = memoryStore()
    const anna = accountStore(raw, 'anna')
    await anna.put(copy('d'))
    await anna.put(copy(refusedCopyId('d', 'a')))
    expect(await anna.keys()).toEqual(['d'])
  })

  it('lists only records without an owner as unowned', async () => {
    const raw = memoryStore()
    await raw.put(copy('old'))
    await accountStore(raw, 'anna').put(copy('d'))
    await raw.put(copy(refusedCopyId('x', 'a')))
    expect(await unownedStore(raw).keys()).toEqual(['old'])
  })

  it('moves the copies of a page set aside to its new id, and only those', async () => {
    const raw = memoryStore()
    const anna = accountStore(raw, 'anna')
    await anna.put(copy(refusedCopyId('old', 'a1')))
    await anna.put(copy(refusedCopyId('other', 'a2')))
    await accountStore(raw, 'ben').put(copy(refusedCopyId('old', 'b1')))
    await moveKeptCopies(anna, 'old', 'new')
    expect((await anna.keptKeys()).sort()).toEqual([
      refusedCopyId('new', 'a1'),
      refusedCopyId('other', 'a2'),
    ])
    expect(await accountStore(raw, 'ben').keptKeys()).toEqual([refusedCopyId('old', 'b1')])
  })

  it('keeps the old record of a copy set aside when the new one is not stored', async () => {
    const memory = memoryStore()
    await memory.put(copy(refusedCopyId('old', 'a1')))
    const full = {
      ...memory,
      persistent: true,
      put: async (c: StoredCopy) => (await memory.put(c), false),
    }
    await moveKeptCopies(full, 'old', 'new')
    expect((await memory.keptKeys()).sort()).toEqual([
      refusedCopyId('new', 'a1'),
      refusedCopyId('old', 'a1'),
    ])
  })

  it('says that a copy in memory does not outlive the tab', async () => {
    expect(await memoryStore().put(copy('d'))).toBe(false)
  })

  it('finds the copies of a page set aside for one account, the newest first', async () => {
    const raw = memoryStore()
    const anna = accountStore(raw, 'anna')
    const aside = (id: string, actor: string, savedAt: number) => ({
      ...copy(refusedCopyId(id, actor)),
      savedAt,
    })
    await anna.put(copy('a:b'))
    await anna.put(aside('a:b', 'a1', 1))
    await anna.put(aside('a:b', 'a2', 2))
    await anna.put(aside('b', 'a3', 3))
    await accountStore(raw, 'ben').put(aside('a:b', 'b1', 4))
    await raw.put(aside('a:b', 'u1', 5))

    const found = await keptCopies(raw, 'anna', 'a:b')
    expect(found.map((c) => c.actorId)).toEqual(['a2', 'a1'])
    await raw.delete(found[0]!.key)
    expect((await keptCopies(raw, 'anna', 'a:b')).map((c) => c.actorId)).toEqual(['a1'])
    // without login, the records without an owner
    expect((await keptCopies(raw, null, 'a:b')).map((c) => c.actorId)).toEqual(['u1'])
  })
})

describe('offline store in IndexedDB', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const failPuts = () =>
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })

  it('keeps a copy in memory when IndexedDB does not take it, and says so', async () => {
    const store = indexedDbStore()
    expect(await store.put(copy('d'))).toBe(true)
    failPuts()
    expect(await store.put({ ...copy('d'), savedAt: 2 })).toBe(false)
    // the newer copy in memory wins over the older one in IndexedDB
    expect((await store.get('d'))?.savedAt).toBe(2)
    expect(await store.keys()).toEqual(['d'])
  })

  it('takes a copy out of memory once IndexedDB takes it again', async () => {
    const store = indexedDbStore()
    const puts = failPuts()
    await store.put({ ...copy('d'), savedAt: 2 })
    puts.mockRestore()
    expect(await store.put({ ...copy('d'), savedAt: 3 })).toBe(true)
    expect((await store.get('d'))?.savedAt).toBe(3)
  })

  it('keeps the newer copy in memory when an older write ends after it failed', async () => {
    const store = indexedDbStore()
    // opens the database
    await store.put(copy('d'))
    const slow = store.put({ ...copy('d'), savedAt: 2 })
    await Promise.resolve()
    const puts = failPuts()
    expect(await store.put({ ...copy('d'), savedAt: 3 })).toBe(false)
    expect(await slow).toBe(false)
    expect((await store.get('d'))?.savedAt).toBe(3)
    puts.mockRestore()
    expect(await store.put({ ...copy('d'), savedAt: 4 })).toBe(true)
    expect((await store.get('d'))?.savedAt).toBe(4)
  })

  it('deletes a copy only while it is the version that was read', async () => {
    const store = accountStore(indexedDbStore(), 'anna')
    await store.put({ ...copy('d'), savedAt: 2 })
    await store.deleteVersion('d', 1)
    expect(await store.get('d')).toBeDefined()
    await store.deleteVersion('d', 2)
    expect(await store.get('d')).toBeUndefined()
  })

  it('deletes a copy from memory and from IndexedDB', async () => {
    const store = indexedDbStore()
    await store.put(copy('a'))
    failPuts()
    await store.put(copy(refusedCopyId('d', 'x')))
    expect(await store.keptKeys()).toEqual([refusedCopyId('d', 'x')])
    await store.delete(refusedCopyId('d', 'x'))
    await store.delete('a')
    expect(await store.get(refusedCopyId('d', 'x'))).toBeUndefined()
    expect(await store.get('a')).toBeUndefined()
    expect(await store.keys()).toEqual([])
  })

  it('fails a delete that IndexedDB refuses, so the user hears of it', async () => {
    const store = indexedDbStore()
    await store.put(copy('a'))
    vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
      throw new DOMException('broken', 'UnknownError')
    })
    await expect(store.delete('a')).rejects.toThrow()
  })

  it('tells whether another tab holds a claim, and does not take it', async () => {
    const { locks, uninstall } = installLocks()
    try {
      const store = accountStore(indexedDbStore(), 'anna')
      expect(await store.isClaimed('d')).toBe(false)
      const release = locks.hold('mkdocseditor-doc-account:anna:d')
      expect(await store.isClaimed('d')).toBe(true)
      expect(await store.isClaimed('other')).toBe(false)
      release()
      expect(await store.claim('d')).not.toBeNull()
      expect(await store.isClaimed('d')).toBe(true)
    } finally {
      uninstall()
    }
  })

  it('does not wait forever for a claim the browser refuses', async () => {
    const { locks, uninstall } = installLocks()
    try {
      vi.spyOn(locks, 'request').mockRejectedValue(new DOMException('denied', 'SecurityError'))
      await expect(indexedDbStore().claim('d')).rejects.toThrow('denied')
    } finally {
      uninstall()
    }
  })
})
