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

/** A server whose pages say where they come from, or that is out of reach. */
function server(reachable = true) {
  const mock = createFetchMock({})
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await mock.fetchFn(input, init)
    if (!reachable) throw new TypeError('Failed to fetch')
    const id = /\/document\/([^/]+)\/content/.exec(String(input))?.[1]
    return id ? new Response(`server ${id}`) : response
  }
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn }))
  return { fetched: () => mock.requests.map((r) => /document\/([^/]+)/.exec(r.url)?.[1]) }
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
    expect(result.unavailable.map((d) => d.id)).toEqual(['never', 'also-never'])
    // after the first failed request, the server counts as out of reach
    expect(fetched()).toEqual(['never'])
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
