import { afterEach, describe, expect, it, vi } from 'vitest'

import { accountStore, memoryStore, refusedCopyId, unownedStore } from './offlineStore'
import type { OfflineStore } from './offlineStore'
import { createStoredCopy } from './storedCopy'

const contents = { epoch: 'e1', actorId: 'a1', bytes: new Uint8Array([1]), serverHeads: ['h1'] }

/** A store that records the order of its writes. */
function recordingStore(): { store: OfflineStore; writes: string[] } {
  const store = memoryStore()
  const writes: string[] = []
  return {
    writes,
    store: {
      ...store,
      put: (copy) => (writes.push(`put ${copy.documentId}`), store.put(copy)),
      delete: (id) => (writes.push(`delete ${id}`), store.delete(id)),
    },
  }
}

function setup(store: OfflineStore, persistMs = 10_000) {
  return createStoredCopy({
    store,
    persistMs,
    retryClaimMs: 60_000,
    documentId: () => 'doc',
    snapshot: () => contents,
    onLateClaim: () => true,
  })
}

describe('createStoredCopy', () => {
  afterEach(() => vi.useRealTimers())

  it('writes under the new id before the old record goes', async () => {
    const { store, writes } = recordingStore()
    const copy = setup(store)
    await copy.open('old')
    await copy.moveTo('new', (await store.claim('new'))!)
    expect(writes).toEqual(['put new', 'delete old'])
    // the claim of the old id is free again
    expect(await store.claim('old')).not.toBeNull()
  })

  it('writes a copy again that did not fit on the disk, so that what is in it can go', async () => {
    vi.useFakeTimers()
    const memory = memoryStore()
    let full = true
    const store: OfflineStore = {
      ...memory,
      persistent: true,
      put: async (copy) => (await memory.put(copy), !full),
    }
    const beside = { ...contents, documentId: 'beside', savedAt: 1 }
    await memory.put(beside)
    const copy = setup(store)
    await copy.open('doc')
    copy.include(beside)
    expect(await copy.persist()).toBe(false)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await memory.get('beside')).toBeDefined()
    full = false
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await memory.get('beside')).toBeUndefined()

    // not after the end
    full = true
    copy.include(beside)
    await copy.persist()
    copy.close()
    await copy.released
    const put = vi.spyOn(store, 'put')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(put).not.toHaveBeenCalled()
  })

  for (const broken of ['delete', 'keptKeys'] as const) {
    it(`moves the claims to the new id when cleaning up the old one fails (${broken})`, async () => {
      const memory = memoryStore()
      const store: OfflineStore = {
        ...memory,
        [broken]: async () => {
          throw new Error('broken')
        },
      }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const copy = setup(store)
      await copy.open('old')
      await copy.moveTo('new', (await store.claim('new'))!)
      expect(await memory.get('new')).toBeDefined()
      expect(await store.claim('old')).not.toBeNull()
      expect(await store.claim('new')).toBeNull()
      expect(warn).toHaveBeenCalled()
      warn.mockRestore()
    })
  }

  it('takes the copies set aside along to the new id', async () => {
    const store = memoryStore()
    const kept = { ...contents, bytes: new Uint8Array([7]), savedAt: 1 }
    await store.put({ ...kept, documentId: refusedCopyId('old', 'ab12') })
    const copy = setup(store)
    await copy.open('old')
    await copy.moveTo('new', (await store.claim('new'))!)
    expect(await store.keptKeys()).toEqual([refusedCopyId('new', 'ab12')])
    expect((await store.get(refusedCopyId('new', 'ab12')))!.bytes).toEqual(kept.bytes)
  })

  describe('on a full disk', () => {
    /** A browser whose disk is full until `full` is false: copies go to memory only. */
    function fullStore() {
      const memory = memoryStore()
      const state = { full: true }
      const store: OfflineStore = {
        ...memory,
        persistent: true,
        put: async (copy) => (await memory.put(copy), !state.full),
      }
      return { memory, store, state }
    }

    it('keeps the old record of a moved copy until the new one is stored', async () => {
      const { memory, store, state } = fullStore()
      await memory.put({ ...contents, documentId: 'old', savedAt: 0 })
      const copy = setup(store)
      await copy.open('old')
      expect(await copy.moveTo('new', (await store.claim('new'))!)).toBe(false)
      expect(await memory.get('old')).toBeDefined()
      // a write that is only in memory does not replace it either
      await copy.persist()
      expect(await memory.get('old')).toBeDefined()
      state.full = false
      await copy.persist()
      expect(await memory.get('old')).toBeUndefined()
      expect(await memory.get('new')).toBeDefined()
    })

    it('writes a moved copy again by itself, so that the old record can go', async () => {
      vi.useFakeTimers()
      const { memory, store, state } = fullStore()
      await memory.put({ ...contents, documentId: 'old', savedAt: 0 })
      const copy = setup(store)
      await copy.open('old')
      await copy.moveTo('new', (await store.claim('new'))!)
      state.full = false
      await vi.advanceTimersByTimeAsync(30_000)
      expect(await memory.get('old')).toBeUndefined()
      copy.close()
    })

    it('keeps the record without an owner when the own copy is not stored', async () => {
      const { memory, store } = fullStore()
      await memory.put({ ...contents, documentId: 'doc', savedAt: 0 })
      const copy = createStoredCopy({
        store: accountStore(store, 'anna'),
        unowned: unownedStore(store),
        persistMs: 10_000,
        retryClaimMs: 60_000,
        documentId: () => 'doc',
        snapshot: () => contents,
        onLateClaim: () => true,
      })
      expect(await copy.open('doc')).toBeDefined()
      expect(copy.isUnowned).toBe(true)
      await copy.keepUnowned()
      expect(await memory.get('doc')).toBeDefined()
    })
  })

  it('works on when the record without an owner cannot be deleted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const memory = memoryStore()
    await memory.put({ ...contents, documentId: 'doc', savedAt: 0 })
    const failing: OfflineStore = {
      ...memory,
      delete: () => Promise.reject(new Error('blocked')),
    }
    const copy = createStoredCopy({
      store: accountStore(memory, 'anna'),
      unowned: unownedStore(failing),
      persistMs: 10_000,
      retryClaimMs: 60_000,
      documentId: () => 'doc',
      snapshot: () => contents,
      onLateClaim: () => true,
    })
    await copy.open('doc')
    await copy.keepUnowned()
    expect(warn).toHaveBeenCalledOnce()
    // its claim is given up all the same
    expect(await memory.claim('doc')).not.toBeNull()
    warn.mockRestore()
  })

  it('drops a copy that was taken in only after a write that has its edits', async () => {
    const memory = memoryStore()
    let finish: (() => void) | undefined
    const store: OfflineStore = {
      ...memory,
      put: async (copy) => {
        await new Promise<void>((resolve) => (finish = resolve))
        await memory.put(copy)
        return true
      },
    }
    const beside = { ...contents, documentId: 'beside', savedAt: 0 }
    await memory.put(beside)
    const copy = setup(store)
    await copy.open('doc')
    const first = copy.persist()
    copy.include(beside)
    finish!()
    await first
    expect(await memory.get('beside')).toBeDefined()
    const second = copy.persist()
    finish!()
    await second
    expect(await memory.get('beside')).toBeUndefined()
  })

  it('leaves a copy that its tab wrote again since it was taken in', async () => {
    const memory = memoryStore()
    const store: OfflineStore = {
      ...memory,
      put: async (copy) => (await memory.put(copy), true),
    }
    const beside = { ...contents, documentId: 'beside', savedAt: 1 }
    const copy = setup(store)
    await copy.open('doc')
    copy.include(beside)
    await memory.put({ ...beside, savedAt: 2 })
    await copy.persist()
    expect((await memory.get('beside'))?.savedAt).toBe(2)
  })

  it('still says that the copy cannot be read when another tab holds it for a moment', async () => {
    const memory = memoryStore()
    let claims = 0
    const store: OfflineStore = {
      ...memory,
      claim: async (id) => (++claims === 2 ? null : memory.claim(id)),
      get: async () => {
        throw new Error('read failed')
      },
    }
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const told: boolean[] = []
    const copy = createStoredCopy({
      store,
      persistMs: 10_000,
      retryClaimMs: 5,
      documentId: () => 'doc',
      snapshot: () => contents,
      onLateClaim: () => true,
      onStorage: ({ unreadable }) => told.push(unreadable),
    })
    await expect(copy.open('doc')).rejects.toThrow()
    copy.schedule()
    await vi.waitFor(() => expect(claims).toBeGreaterThan(3))
    copy.drop()
    expect(told).not.toContain(false)
    error.mockRestore()
  })

  it('writes nothing without the claim', async () => {
    const { store, writes } = recordingStore()
    await store.claim('doc')
    const copy = setup(store)
    expect(await copy.open('doc')).toBeUndefined()
    expect(copy.claimed).toBe(false)
    await copy.persist()
    expect(writes).toEqual([])
  })

  it('asks again for a claim another holder had, without waiting for further changes', async () => {
    vi.useFakeTimers()
    const store = memoryStore()
    const release = (await store.claim('doc'))!
    const onLateClaim = vi.fn(() => true)
    const copy = createStoredCopy({
      store,
      persistMs: 10_000,
      retryClaimMs: 5_000,
      documentId: () => 'doc',
      snapshot: () => contents,
      onLateClaim,
    })
    expect(await copy.open('doc')).toBeUndefined()
    // one change right away, and none after it: the retry must not depend on more of them
    copy.schedule()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(copy.claimed).toBe(false)
    release()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(copy.claimed).toBe(true)
    expect(onLateClaim).toHaveBeenCalledTimes(1)
    copy.close()
  })

  it('groups changes into one delayed write', async () => {
    vi.useFakeTimers()
    const { store, writes } = recordingStore()
    const copy = setup(store, 300)
    await copy.open('doc')
    copy.schedule()
    copy.schedule()
    await vi.advanceTimersByTimeAsync(299)
    expect(writes).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(writes).toEqual(['put doc'])
  })

  it('writes a pending change right away when the page goes away', async () => {
    const { store, writes } = recordingStore()
    const copy = setup(store)
    await copy.open('doc')
    copy.watchPage()
    window.dispatchEvent(new Event('pagehide'))
    expect(writes).toEqual([]) // nothing was pending
    copy.schedule()
    window.dispatchEvent(new Event('pagehide'))
    expect(writes).toEqual(['put doc'])
    copy.close()
  })

  it('writes once more on close and gives up the claim', async () => {
    const { store, writes } = recordingStore()
    const copy = setup(store)
    await copy.open('doc')
    copy.close()
    await vi.waitFor(() => expect(copy.claimed).toBe(false))
    expect(writes).toEqual(['put doc'])
    expect(await store.claim('doc')).not.toBeNull()
  })
})

describe('stored copies per account', () => {
  const copy = (documentId: string) => ({ ...contents, documentId, savedAt: 0 })

  it('keeps the records of accounts apart', async () => {
    const raw = memoryStore()
    const anna = accountStore(raw, 'anna')
    const ben = accountStore(raw, 'ben')
    await anna.put(copy('doc'))
    expect((await anna.get('doc'))?.documentId).toBe('doc')
    expect(await ben.get('doc')).toBeUndefined()
    expect(await raw.get('doc')).toBeUndefined()
    expect(await anna.keys()).toEqual(['doc'])
    expect(await ben.keys()).toEqual([])
  })

  it('claims per account', async () => {
    const raw = memoryStore()
    const anna = await accountStore(raw, 'anna').claim('doc')
    expect(anna).not.toBeNull()
    expect(await accountStore(raw, 'anna').claim('doc')).toBeNull()
    expect(await accountStore(raw, 'ben').claim('doc')).not.toBeNull()
    expect(await raw.claim('doc')).not.toBeNull()
  })

  it('lists neither account nor refused records as records without an owner', async () => {
    const raw = memoryStore()
    await raw.put(copy('old'))
    await accountStore(raw, 'anna').put(copy('doc'))
    await raw.put(copy(refusedCopyId('doc', 'a1')))
    await accountStore(raw, 'anna').put(copy(refusedCopyId('doc', 'a1')))
    expect(await unownedStore(raw).keys()).toEqual(['old'])
    expect(await accountStore(raw, 'anna').keys()).toEqual(['doc'])
  })
})
