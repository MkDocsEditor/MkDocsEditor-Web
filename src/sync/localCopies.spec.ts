import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { loadAutomerge } from './automerge'
import { countUnsyncedCopies, keptCopiesOf } from './localCopies'
import { memoryStore, refusedCopyId, typedCopyId } from './offlineStore'
import type { OfflineStore } from './offlineStore'

const state = vi.hoisted(() => ({ store: null as unknown }))
vi.mock('./account', () => ({ currentAccount: () => null }))
vi.mock('./offlineStore', async (original) => ({
  ...(await original<typeof import('./offlineStore')>()),
  getOfflineStore: () => state.store,
}))

describe('the copies of this browser', () => {
  let store: OfflineStore
  beforeEach(async () => {
    store = memoryStore()
    state.store = store
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const A = await loadAutomerge()
    const doc = A.from({ content: 'Text' })
    await store.put({
      documentId: 'synced',
      epoch: 'e',
      actorId: 'a',
      bytes: A.save(doc),
      serverHeads: A.getHeads(doc),
      savedAt: 0,
    })
  })
  afterEach(() => vi.restoreAllMocks())

  it('counts a copy that cannot be read as one with unsynced edits', async () => {
    expect(await countUnsyncedCopies()).toBe(0)
    state.store = {
      ...store,
      get: async (_id: string, strict?: boolean) => {
        if (strict) throw new Error('read failed')
        return undefined
      },
    }
    expect(await countUnsyncedCopies()).toBe(1)
    // what the open session knows wins
    expect(await countUnsyncedCopies(new Map([['synced', false]]))).toBe(0)
  })

  it('counts a page once with what several tabs left beside its copy', async () => {
    const copy = (await store.get('synced'))!
    // what the server refused does not go with the next sign-in
    await store.put({ ...copy, documentId: refusedCopyId('other', 'a'), serverHeads: [] })
    expect(await countUnsyncedCopies()).toBe(0)
    for (const actor of ['b', 'c'])
      await store.put({ ...copy, documentId: typedCopyId('synced', actor), serverHeads: [] })
    expect(await countUnsyncedCopies()).toBe(1)
    expect(await countUnsyncedCopies(new Map([['synced', false]]))).toBe(1)
  })

  it('lists a damaged copy set aside with its bytes, without a text', async () => {
    const bytes = new Uint8Array([1, 2, 3])
    const copy = (await store.get('synced'))!
    await store.put({ ...copy, documentId: refusedCopyId('synced', 'a'), bytes })
    expect(await keptCopiesOf('synced')).toEqual([
      { key: refusedCopyId('synced', 'a'), savedAt: 0, text: null, bytes },
    ])
  })
})
