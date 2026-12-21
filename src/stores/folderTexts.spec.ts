import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { DocumentModel } from '@/api'
import { loadAutomerge } from '@/sync/automerge'
import { getOfflineStore } from '@/sync/offlineStore'
import { wikiCopy } from '@/sync/wikiCopy'
import { createFetchMock } from '@/test/fetchMock'

import { folderTexts } from './folderTexts'

const doc = (id: string, modtime = '2026-03-01T00:00:00Z'): DocumentModel => ({
  type: 'document',
  id,
  name: id,
  filesize: 1,
  modtime,
  url: `${id}/`,
})

/**
 * A server whose pages say where they come from, or that is out of reach; `gone` are 404,
 * `refused` 401.
 */
function server(reachable = true, gone: string[] = [], refused: string[] = []) {
  const mock = createFetchMock({})
  const signals: (AbortSignal | undefined)[] = []
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await mock.fetchFn(input, init)
    signals.push(init?.signal ?? undefined)
    if (!reachable) throw new TypeError('Failed to fetch')
    const id = /\/document\/([^/]+)\/content/.exec(String(input))?.[1]
    if (id && gone.includes(id)) return new Response('{"error":"not found"}', { status: 404 })
    if (id && refused.includes(id))
      return new Response('{"error":"not signed in"}', { status: 401 })
    return id ? new Response(`server ${id}`) : response
  }
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn }))
  return {
    fetched: () => mock.requests.map((r) => /document\/([^/]+)/.exec(r.url)?.[1]),
    signals,
  }
}

/** A stored copy of the page; with `edited`, it has edits the server does not have. */
async function storeCopy(id: string, text: string, edited: boolean): Promise<void> {
  const A = await loadAutomerge()
  let am = A.from({ content: 'synced' })
  const serverHeads = A.getHeads(am)
  if (edited) am = A.change(am, (d) => void (d.content = text))
  await getOfflineStore().put({
    documentId: id,
    epoch: 'e',
    actorId: 'a',
    bytes: A.save(am),
    serverHeads,
    savedAt: 0,
  })
}

describe('folderTexts', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    await wikiCopy().clear()
    for (const id of await getOfflineStore().keys()) await getOfflineStore().delete(id)
  })

  it('takes unsynced local edits, current stored pages, and fetches the others', async () => {
    const { fetched } = server()
    await storeCopy('local', 'my edits', true)
    await storeCopy('synced', 'whatever', false)
    await wikiCopy().putPage('stored', { text: 'stored text', modtime: '2026-03-01T00:00:00Z' })
    await wikiCopy().putPage('old', { text: 'old text', modtime: '2026-01-01T00:00:00Z' })
    const progress: number[] = []
    const result = await folderTexts(
      [doc('local'), doc('synced'), doc('stored'), doc('old'), doc('new')],
      { progress: (done) => progress.push(done) },
    )
    expect(Object.fromEntries(result.texts)).toEqual({
      local: 'my edits',
      synced: 'server synced',
      stored: 'stored text',
      old: 'server old',
      new: 'server new',
    })
    expect(result.unavailable).toEqual([])
    expect(fetched()).toEqual(['synced', 'old', 'new'])
    expect(progress).toEqual([1, 2, 3, 4, 5])
  })

  it('takes older texts offline, leaves out what it never had, and stops asking', async () => {
    const { fetched } = server(false)
    await wikiCopy().putPage('old', { text: 'old text', modtime: '2026-01-01T00:00:00Z' })
    const result = await folderTexts([doc('never'), doc('old'), doc('also-never')])
    expect(Object.fromEntries(result.texts)).toEqual({ old: 'old text' })
    expect(result.unavailable.map((u) => [u.document.id, u.reason])).toEqual([
      ['never', 'offline'],
      ['also-never', 'offline'],
    ])
    // after the first failed request, the server counts as out of reach
    expect(fetched()).toEqual(['never'])
  })

  it('takes the local copy offline over an older fetched text, also a synced one', async () => {
    server(false)
    await storeCopy('page', 'whatever', false)
    await wikiCopy().putPage('page', { text: 'fetched before', modtime: '2026-01-01T00:00:00Z' })
    const result = await folderTexts([doc('page')])
    expect(result.texts.get('page')).toBe('synced')
  })

  it('tells pages that are gone from the server apart, and asks for the others', async () => {
    const { fetched, signals } = server(true, ['gone'])
    const stop = new AbortController()
    const result = await folderTexts([doc('gone'), doc('there')], { signal: stop.signal })
    expect(result.unavailable.map((u) => [u.document.id, u.reason])).toEqual([['gone', 'gone']])
    expect(result.texts.get('there')).toBe('server there')
    expect(fetched()).toEqual(['gone', 'there'])
    // Cancel stops the request too
    expect(signals.every((signal) => signal === stop.signal)).toBe(true)
  })

  it('asks for no more pages once the server refused one, and keeps what it has', async () => {
    const { fetched } = server(true, [], ['first'])
    await wikiCopy().putPage('stored', { text: 'stored text', modtime: '2026-01-01T00:00:00Z' })
    const result = await folderTexts([doc('first'), doc('later'), doc('stored')])
    expect(fetched()).toEqual(['first'])
    expect(result.unavailable.map((u) => [u.document.id, u.reason])).toEqual([
      ['first', 'refused'],
      ['later', 'refused'],
    ])
    // an older stored text is better than none
    expect(result.texts.get('stored')).toBe('stored text')
  })

  it('stops with the signal', async () => {
    server()
    const stop = new AbortController()
    stop.abort()
    await expect(folderTexts([doc('a')], { signal: stop.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
  })
})
