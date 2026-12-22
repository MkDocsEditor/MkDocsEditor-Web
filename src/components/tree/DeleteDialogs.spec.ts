import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { ResourceModel } from '@/api'
import { clearResourceUrls, isResourceLoaded, seedResourceUrl } from '@/services/resourceUrls'
import { useItemActionsStore } from '@/stores/itemActions'
import { useLiveStore } from '@/stores/live'
import { useNotifyStore } from '@/stores/notify'
import { usePagesStore } from '@/stores/pages'
import { useTreeStore } from '@/stores/tree'
import { useUploadsStore } from '@/stores/uploads'
import { memoryDeleteQueue, ownDeletes, setDeleteQueue } from '@/sync/deletes'
import { sha256Hex } from '@/sync/uploads'
import { createFetchMock, json } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'
import { mountWithPlugins } from '@/test/mount'

import DeleteDialogs from './DeleteDialogs.vue'

const buttons = () => [...document.querySelectorAll<HTMLElement>('[data-testid="confirm-button"]')]
const dialogText = () => document.querySelector('.v-overlay--active .v-card')?.textContent ?? ''

async function setup(path: string, deleteStatus = 204, resourceStatus = 204) {
  const deletes: string[] = []
  const mock = createFetchMock({
    'GET /section/': () => json(sampleTree()),
    'GET /section/s-kuchen/backlinks/': () => json({ backlinks: [] }),
    'GET /document/d-apfel/backlinks/': () => json({ backlinks: [] }),
    'GET /resource/r-apfel/backlinks/': () => Promise.reject(new TypeError('offline')),
    'GET /resource/r-apfel/content/': () => new Response('alt'),
    'POST /reservations/': () => Promise.reject(new TypeError('offline')),
    'DELETE /reservations/r-new-0000-0000-0000-000000000000/': () =>
      new Response(null, { status: 204 }),
    'DELETE /resource/r-apfel/': (r) => {
      deletes.push(r.url)
      return resourceStatus === 204
        ? new Response(null, { status: 204 })
        : json({ message: 'boom' }, resourceStatus)
    },
    'DELETE /section/s-kuchen/': (r) => {
      deletes.push(r.url)
      return new Response(null, { status: 204 })
    },
    'DELETE /document/d-apfel/': (r) => {
      deletes.push(r.url)
      return deletes.length <= 2 && deleteStatus === 409
        ? json({ error: 'in use' }, 409)
        : new Response(null, { status: 204 })
    },
  })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  const mounted = await mountWithPlugins(DeleteDialogs, { initialPath: path })
  await useTreeStore().load()
  return { ...mounted, deletes, actions: useItemActionsStore() }
}

async function confirmLast(): Promise<void> {
  await vi.waitFor(() => expect(buttons().length).toBeGreaterThan(0))
  buttons().at(-1)!.click()
  await flushPromises()
}

describe('DeleteDialogs', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    setDeleteQueue(null)
  })

  it.each([
    [204, false],
    [500, true],
  ])(
    'online, gives up a new version not on the server yet only once the file is gone (%i)',
    async (status, kept) => {
      vi.spyOn(crypto, 'randomUUID').mockReturnValue('r-new-0000-0000-0000-000000000000')
      const { actions, deletes, wrapper } = await setup('/section/s-urlaub', 204, status)
      const tree = useTreeStore()
      const uploads = useUploadsStore()
      expect(
        await uploads.replace(tree.get('r-apfel') as ResourceModel, new File(['neu'], 'apfel.png')),
      ).toBe('staged')
      expect(uploads.stagedReplace('r-apfel')).toBeDefined()
      actions.remove(tree.get('r-apfel')!)
      await confirmLast()
      await vi.waitFor(() => expect(deletes).toEqual(['http://b/resource/r-apfel/']))
      await flushPromises()
      expect(uploads.stagedReplace('r-apfel') !== undefined).toBe(kept)
      vi.restoreAllMocks()
      wrapper.unmount()
    },
  )

  it('deletes a file offline with the pages of this browser that link to it, and the version the server has', async () => {
    setDeleteQueue(memoryDeleteQueue())
    const { actions, wrapper } = await setup('/section/s-urlaub')
    useLiveStore().connectionLost = true
    const tree = useTreeStore()
    const uploads = useUploadsStore()
    // a new version the server does not have yet
    expect(
      await uploads.replace(tree.get('r-apfel') as ResourceModel, new File(['neu'], 'apfel.png')),
    ).toBe('staged')
    const staged = uploads.stagedReplace('r-apfel')!
    usePagesStore().pages = new Map([
      ['d-apfel', { text: 'Siehe ![Apfel](apfel.png)', modtime: '' }],
      ['d-index', { text: 'Nichts', modtime: '' }],
    ])
    actions.remove(tree.get('r-apfel')!)
    await flushPromises()
    expect(dialogText()).toContain('1 page in this browser link')
    expect(dialogText()).toContain('Links could not be checked with the server')
    await confirmLast()
    await vi.waitFor(async () => expect(await ownDeletes()).toHaveLength(1))
    const [queued] = await ownDeletes()
    expect(queued).toMatchObject({
      resourceId: 'r-apfel',
      sha256: staged.base!.sha256,
      backlinks: ['d-apfel'],
    })
    expect(uploads.stagedReplace('r-apfel')).toBeUndefined()
    wrapper.unmount()
  })

  it('deletes offline the version the question was about, also when newer ones loaded since', async () => {
    setDeleteQueue(memoryDeleteQueue())
    const { actions, wrapper } = await setup('/section/s-urlaub')
    const blobs: Blob[] = []
    URL.createObjectURL = vi.fn((blob: Blob) => `blob:${blobs.push(blob) - 1}`)
    URL.revokeObjectURL = vi.fn()
    vi.stubGlobal('fetch', (url: string) =>
      Promise.resolve({ blob: () => Promise.resolve(blobs[Number(url.slice('blob:'.length))]) }),
    )
    const seen = useTreeStore().get('r-apfel') as ResourceModel
    const version = (text: string) => ({ ...seen, filesize: text.length })
    seedResourceUrl(seen, new Blob(['gesehen']))
    actions.remove(seen)
    await flushPromises()
    for (const text of ['neuer', 'am neuesten']) seedResourceUrl(version(text), new Blob([text]))
    useLiveStore().connectionLost = true
    await confirmLast()
    await vi.waitFor(async () => expect(await ownDeletes()).toHaveLength(1))
    expect((await ownDeletes())[0]!.sha256).toBe(await sha256Hex(new Blob(['gesehen'])))
    // the question is over: only the newest ones stay
    expect(isResourceLoaded(seen)).toBe(false)
    expect(isResourceLoaded(version('am neuesten'))).toBe(true)
    clearResourceUrls()
    vi.unstubAllGlobals()
    wrapper.unmount()
  })

  it('deletes a folder and leaves a page inside it for the parent folder', async () => {
    const { actions, deletes, router, wrapper } = await setup('/document/d-apfel')
    actions.remove(useTreeStore().get('s-kuchen')!)
    await flushPromises()
    expect(dialogText()).toContain('Delete folder?')
    expect(dialogText()).toContain('is deleted with everything in it')
    await confirmLast()
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/section/s-rezepte'))
    await vi.waitFor(() => expect(deletes).toEqual(['http://b/section/s-kuchen/']))
    expect(useNotifyStore().queue.at(-1)?.text).toBe('Deleted “Kuchen”')
    wrapper.unmount()
  })

  it('stays where it is when the open page is somewhere else', async () => {
    const { actions, router, wrapper } = await setup('/section/s-urlaub')
    actions.remove(useTreeStore().get('s-kuchen')!)
    await confirmLast()
    expect(router.currentRoute.value.fullPath).toBe('/section/s-urlaub')
    wrapper.unmount()
  })

  it('offers to delete a page anyway that someone has open', async () => {
    const { actions, deletes, router, wrapper } = await setup('/document/d-apfel', 409)
    actions.remove(useTreeStore().get('d-apfel')!)
    await confirmLast()
    await vi.waitFor(() => expect(dialogText()).toContain('Being edited right now'), {
      timeout: 2000,
    })
    await confirmLast()
    // the first try again in case the own editor had not closed yet
    expect(deletes).toEqual([
      'http://b/document/d-apfel/',
      'http://b/document/d-apfel/',
      'http://b/document/d-apfel/?force=true',
    ])
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/section/s-kuchen'))
    wrapper.unmount()
  })
})
