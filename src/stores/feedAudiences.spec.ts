import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Mock } from 'vitest'

import type { AudienceItem } from '@/stores/feedAudiences'
import { useLiveStore } from '@/stores/live'
import { audienceServer, folderAudience } from '@/test/feedAudiences'

describe('feed audiences store', () => {
  beforeEach(() => setActivePinia(createPinia()))

  const item = (server: Awaited<ReturnType<typeof audienceServer>>, id: string) =>
    server.tree.get(id) as AudienceItem

  it('takes the nearest setting: the page, then its folder, then the folder above', async () => {
    const server = await audienceServer({
      audiences: [folderAudience('s-rezepte', ['ben']), folderAudience('s-kuchen', ['cleo'])],
      documents: [{ documentId: 'd-suppe', path: 'x', everyone: false, accountIds: ['dora'] }],
    })
    const { store } = server
    expect(store.resolve(item(server, 'd-apfel'))).toMatchObject({
      audience: ['cleo'],
      from: { id: 's-kuchen' },
    })
    expect(store.resolve(item(server, 'd-suppe'))).toMatchObject({
      audience: ['dora'],
      from: { id: 'd-suppe' },
    })
    expect(store.hint(item(server, 'd-apfel'))).toBe('Activity shown to Cleo (from Kuchen)')
  })

  it('marks an own Everyone below a restricted folder, but not what inherits it', async () => {
    const server = await audienceServer({
      audiences: [folderAudience('s-rezepte', ['ben']), folderAudience('s-kuchen', 'everyone')],
    })
    const { store } = server
    const kuchen = item(server, 's-kuchen')
    expect(store.isRestricted(kuchen)).toBe(false)
    expect(store.isMarked(kuchen)).toBe(true)
    expect(store.hint(kuchen)).toBe('Activity shown to everyone')
    expect(store.isMarked(item(server, 'd-apfel'))).toBe(false)
    expect(store.hint(item(server, 'd-apfel'))).toBeUndefined()
  })

  it('after a timed-out request, sends the old value again instead of skipping it', async () => {
    const server = await audienceServer({
      audiences: [folderAudience('s-kuchen', ['u-anna'])],
      hold: true,
    })
    const { store, held } = server
    const kuchen = item(server, 's-kuchen')
    const loads = server.loads()
    store.choose(kuchen, 'everyone')
    await flushPromises()
    // tapped back while it runs: the same as what was loaded
    store.choose(kuchen, ['u-anna'])
    // the server applied Everyone, but its answer timed out
    held[0]!.fail(504, true)
    await flushPromises()
    expect(server.writes()).toEqual([
      'PUT /section/s-kuchen/feed-audience/ {"everyone":true}',
      'PUT /section/s-kuchen/feed-audience/ {"accountIds":["u-anna"]}',
    ])
    held[1]!.release()
    await flushPromises()
    // and reloads, as the failed one may have been applied
    expect(server.loads()).toBe(loads + 1)
    expect(store.ownSetting('s-kuchen')).toEqual(['u-anna'])
  })

  it('sends the old value again when the answer of the new one was dropped for a load', async () => {
    const server = await audienceServer({
      audiences: [folderAudience('s-kuchen', ['ben'])],
      hold: true,
    })
    const { store, held } = server
    const kuchen = item(server, 's-kuchen')
    store.choose(kuchen, ['cleo'])
    await flushPromises()
    // an event loads meanwhile, before the server applied it
    useLiveStore().feedAudiencesVersion++
    await flushPromises()
    // tapped back to the value that load still shows
    store.choose(kuchen, ['ben'])
    held[0]!.release()
    await flushPromises()
    // the answer came after the load started, so it was dropped: the old value is sent anyway
    expect(server.writes()).toEqual([
      'PUT /section/s-kuchen/feed-audience/ {"accountIds":["cleo"]}',
      'PUT /section/s-kuchen/feed-audience/ {"accountIds":["ben"]}',
    ])
    held[1]!.release()
    await flushPromises()
    expect(store.ownSetting('s-kuchen')).toEqual(['ben'])
  })

  it('skips a choice the server is known to have', async () => {
    const server = await audienceServer({ audiences: [folderAudience('s-kuchen', ['ben'])] })
    server.store.choose(item(server, 's-kuchen'), ['ben'])
    await flushPromises()
    expect(server.writes()).toEqual([])
  })

  it('changes two folders at once: the dropped answer of the first is loaded again', async () => {
    const server = await audienceServer({ hold: true })
    const { store, held } = server
    store.choose(item(server, 's-kuchen'), ['ben'])
    store.choose(item(server, 's-urlaub'), ['cleo'])
    await flushPromises()
    // Urlaub answers first, before Kuchen is applied; then Kuchen's answer is the older request's
    held[1]!.release()
    await flushPromises()
    held[0]!.release()
    await flushPromises()
    // so it is not used, but loaded again
    expect(store.ownSetting('s-kuchen')).toEqual(['ben'])
    expect(store.ownSetting('s-urlaub')).toEqual(['cleo'])
    expect(store.chosenSetting('s-kuchen')).toEqual(['ben'])
  })

  it('gives up on a request after a while, so later choices are not held back', async () => {
    const server = await audienceServer()
    server.store.choose(item(server, 's-kuchen'), 'everyone')
    await flushPromises()
    const fetchFn = server.mock.fetchFn as unknown as Mock<typeof fetch>
    const init = fetchFn.mock.calls.at(-1)![1]!
    expect(init.method).toBe('PUT')
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })
})
