import { describe, expect, it } from 'vitest'

import { accountStore, keptCopies, memoryStore, refusedCopyId, unownedStore } from './offlineStore'
import type { StoredCopy } from './offlineStore'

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
