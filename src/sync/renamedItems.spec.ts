import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { ApiClient, setApiClient } from '@/api'
import type { ReservationItem } from '@/api'
import { createFetchMock, json } from '@/test/fetchMock'

import { localCopies } from './localCopies'
import { getOfflineStore, typedCopyId } from './offlineStore'
import type { StoredCopy } from './offlineStore'
import { dueItems, forgetRebased, noteRebased, rememberRenamed, sendDue } from './renamedItems'
import type { RebasedPage } from './renamedItems'
import { currentOwner } from './uploads'

const DAY = 24 * 60 * 60 * 1000
const NOW = new Date('2026-12-22T12:00:00Z').getTime()

const item = (id: string, doneAt = NOW, owner = currentOwner(), namedAt?: number) => ({
  reservationId: id,
  type: 'resource' as const,
  path: `Garten/${id}.png`,
  sha256: 'a'.repeat(64),
  size: 1,
  mimeType: 'image/png',
  owner,
  namedAt: namedAt ?? doneAt,
  doneAt,
})

/** The page `d-1` with links to `ids`, whose newest unsynced edit is from `typedAt`. */
const page = (ids: string[], typedAt?: number, actorId = 'a-2'): RebasedPage => ({
  id: 'd-1',
  actorId,
  text: ids.map((id) => `![](${id}.png)`).join('\n'),
  paths: ['Garten/Plan.md'],
  typedAt,
})

const due = () => Object.fromEntries(dueItems().map((i) => [i.reservationId, i.due!]))
const actors = (id: string) => due()[id]?.map((d) => d.actorId)

describe('items the server gave another name', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  })
  afterEach(() => {
    vi.useRealTimers()
    localStorage.clear()
    forgetRebased()
  })

  /** A server that answers `POST /reservations/` with `answer`, and its calls. */
  function serve(
    answer: (items: ReservationItem[], call: number) => object | number = () => ({ state: 'done' }),
    cancelStatus = () => 204,
  ) {
    const calls: ReservationItem[][] = []
    const cancelled: string[] = []
    const mock = createFetchMock({
      'POST /reservations/': (request) => {
        const { items } = JSON.parse(String(request.body)) as { items: ReservationItem[] }
        calls.push(items)
        const result = answer(items, calls.length)
        if (typeof result === 'number') return json({ message: 'Nope' }, result)
        return json({ results: items.map((i) => ({ reservationId: i.reservationId, ...result })) })
      },
      'DELETE /reservations/f-1/': () => {
        cancelled.push('f-1')
        const status = cancelStatus()
        return status === 204 ? new Response(null, { status }) : json({ message: 'no' }, status)
      },
    })
    setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
    return { calls, cancelled }
  }
  const send = () => sendDue('Firefox', () => new AbortController().signal)

  describe('a page with a new actor after that', () => {
    it.each([
      ['its unsynced text is from before', NOW - 1, ['a-2']],
      ['its newest unsynced edit is from later: it may mean another item', NOW + 1, undefined],
      ['nobody knows when its text was typed', undefined, undefined],
    ])('%s', (_, typedAt, expected) => {
      rememberRenamed(item('f-1'))
      noteRebased(page(['f-1'], typedAt), currentOwner())
      expect(actors('f-1')).toEqual(expected)
    })

    it('is not due when its link was typed while the file was sent under its new name', () => {
      noteRebased(page(['f-2'], NOW - 5), currentOwner())
      const named = (id: string) => item(id, NOW, currentOwner(), NOW - 10)
      rememberRenamed(named('f-1'))
      noteRebased(page(['f-1'], NOW - 5), currentOwner())
      // also when it was rebased before the file was done
      rememberRenamed(named('f-2'))
      expect(due()).toEqual({})
      noteRebased(page(['f-1'], NOW - 10), currentOwner())
      expect(actors('f-1')).toEqual(['a-2'])
    })

    it('is not due for an entry of an older version, which does not say when it got its name', () => {
      rememberRenamed({ ...item('f-1'), namedAt: undefined })
      noteRebased(page(['f-1'], NOW - 1), currentOwner())
      expect(due()).toEqual({})
    })

    it('is due whatever was typed when it was rebased before the item was done', () => {
      noteRebased(page(['f-1']), currentOwner())
      vi.setSystemTime(NOW + 10)
      rememberRenamed(item('f-1', NOW + 10))
      expect(actors('f-1')).toEqual(['a-2'])
    })

    it('is held to the rule when the item is only noted later, for example by another tab', () => {
      vi.setSystemTime(NOW + 10)
      noteRebased(page(['f-1'], NOW + 5), currentOwner())
      rememberRenamed(item('f-1', NOW))
      expect(due()).toEqual({})
    })
  })

  it('keeps the due pages of an earlier note, and when the item was done', () => {
    rememberRenamed(item('f-1'), [{ id: 'd-7', actorId: 'c-1' }])
    rememberRenamed(item('f-1', NOW + DAY), [{ id: 'd-8', actorId: 'c-2' }])
    expect(actors('f-1')).toEqual(['c-1', 'c-2'])
    expect(dueItems()[0]!.doneAt).toBe(NOW)
  })

  it('names at most 100 pages, the newest ones', () => {
    const documents = Array.from({ length: 101 }, (_, i) => ({ id: `d-${i}`, actorId: `a-${i}` }))
    rememberRenamed(item('f-1'), documents)
    expect(due()['f-1']).toEqual(documents.slice(1))
  })

  it('forgets an item after 29 days', () => {
    rememberRenamed(item('f-1', NOW - 28 * DAY))
    rememberRenamed(item('f-2', NOW - 30 * DAY))
    noteRebased(page(['f-1', 'f-2'], NOW - 40 * DAY), currentOwner())
    expect(Object.keys(due())).toEqual(['f-1'])
    expect(Object.keys(localStorage).filter((key) => key.includes('f-2'))).toEqual([])
  })

  it('keeps the pages and items of accounts apart', () => {
    const other = { ...currentOwner(), account: 'bob' }
    rememberRenamed(item('f-1', NOW, other))
    noteRebased(page(['f-1', 'f-2'], NOW - 1), currentOwner())
    // done after the rebase, but of the other account
    rememberRenamed(item('f-2', NOW + 1, other))
    const entries = Object.entries(localStorage)
      .filter(([key]) => key.startsWith('mkdocseditor-renamed:'))
      .map(([, value]) => JSON.parse(String(value)) as { due?: unknown })
    expect(entries).toHaveLength(2)
    expect(entries.every((entry) => entry.due === undefined)).toBe(true)
  })

  it('sends at most 100 at once, and a refused call only drops its own', async () => {
    for (let i = 0; i < 101; i++) rememberRenamed(item(`f-${i}`), [{ id: 'd-1', actorId: 'a-2' }])
    const { calls } = serve((_, call) => (call === 1 ? 400 : 503))
    await expect(send()).rejects.toMatchObject({ status: 503 })
    expect(calls.map((items) => items.length)).toEqual([100, 1])
    // the refused ones do not go again, the last one does
    expect(Object.keys(due())).toEqual([calls[1]![0]!.reservationId])
  })

  describe('a due page that is edited before it is sent', () => {
    const copy = (times: Partial<StoredCopy>, documentId = 'd-1') =>
      localCopies().store.put({
        documentId,
        epoch: 'e',
        actorId: 'a-2',
        bytes: new Uint8Array(),
        serverHeads: [],
        savedAt: NOW,
        ...times,
      })
    afterEach(async () => {
      const { store } = localCopies()
      for (const key of [...(await store.keys()), ...(await store.keptKeys())])
        await store.delete(key)
      vi.restoreAllMocks()
    })
    const note = () => {
      rememberRenamed(item('f-1'), [
        { id: 'd-1', actorId: 'a-2' },
        { id: 'd-2', actorId: 'b-1' },
      ])
      return serve().calls
    }
    const sent = (calls: ReservationItem[][]) =>
      calls.flat().map((i) => i.documents!.map((d) => d.id))

    it.each([
      ['before the item was done', { actorTypedAt: NOW, typedAt: undefined }, ['d-1', 'd-2']],
      ['after that', { actorTypedAt: NOW + 1, typedAt: undefined }, ['d-2']],
      ['before that, in a copy of an older version', { typedAt: NOW }, ['d-1', 'd-2']],
      ['nobody knows when', {}, ['d-2']],
    ])('goes along only when its edits are from before: %s', async (_, times, expected) => {
      const calls = note()
      await copy(times)
      await send()
      expect(sent(calls)).toEqual([expected])
      expect(due()).toEqual({})
    })

    it('stays when the edits are beside the copy that another tab has', async () => {
      const calls = note()
      await copy({ actorTypedAt: NOW - 1, actorId: 'c-1' })
      await copy({ actorTypedAt: NOW + 1 }, typedCopyId('d-1', 'a-2'))
      await send()
      expect(sent(calls)).toEqual([['d-2']])
    })

    it('asks nothing when no page is left', async () => {
      const { calls } = serve()
      rememberRenamed(item('f-1'), [{ id: 'd-1', actorId: 'a-2' }])
      await copy({ actorTypedAt: NOW + 1 })
      await send()
      expect(calls).toEqual([])
      expect(due()).toEqual({})
    })

    it('stays when it was edited while the file was sent under its new name', async () => {
      const { calls } = serve()
      rememberRenamed(item('f-1', NOW, currentOwner(), NOW - 10), [{ id: 'd-1', actorId: 'a-2' }])
      await copy({ actorTypedAt: NOW - 5 })
      await send()
      expect(calls).toEqual([])
    })

    it('waits while its copy cannot be read', async () => {
      const calls = note()
      const store = getOfflineStore()
      const get = store.get.bind(store)
      const read = vi.spyOn(store, 'get').mockImplementation(async (id, strict) => {
        if (id.endsWith('d-1')) throw new Error('read failed')
        return get(id, strict)
      })
      await send()
      expect(sent(calls)).toEqual([['d-2']])
      expect(due()['f-1']).toEqual([{ id: 'd-1', actorId: 'a-2' }])
      read.mockRestore()
      await send()
      expect(sent(calls)).toEqual([['d-2'], ['d-1']])
    })
  })

  it('keeps a page that became due while the others were sent', async () => {
    rememberRenamed(item('f-1'), [{ id: 'd-1', actorId: 'a-2' }])
    serve(() => {
      noteRebased(page(['f-1'], NOW - 1, 'a-3'), currentOwner())
      return { state: 'done' }
    })
    await send()
    expect(actors('f-1')).toEqual(['a-3'])
  })

  it('tries again when the reservation of a forgotten item could not be cancelled', async () => {
    rememberRenamed(item('f-1'), [{ id: 'd-1', actorId: 'a-2' }])
    let status = 503
    const { calls, cancelled } = serve(
      () => ({ state: 'registered' }),
      () => status,
    )
    await expect(send()).rejects.toMatchObject({ status: 503 })
    expect(actors('f-1')).toEqual(['a-2'])
    status = 204
    await send()
    expect(calls).toHaveLength(2)
    expect(cancelled).toHaveLength(2)
    expect(localStorage).toHaveLength(0)
  })
})
