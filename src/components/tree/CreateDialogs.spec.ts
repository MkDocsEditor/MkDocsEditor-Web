import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { ResourceModel } from '@/api'
import { useItemActionsStore } from '@/stores/itemActions'
import { useLiveStore } from '@/stores/live'
import { useLocalPagesStore } from '@/stores/localPages'
import { useTreeStore } from '@/stores/tree'
import { useUploadsStore } from '@/stores/uploads'
import * as automerge from '@/sync/automerge'
import { localCopies } from '@/sync/localCopies'
import { memoryPageQueue, pageQueue, setPageQueue } from '@/sync/pageQueue'
import { createFetchMock, json } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'
import { mountWithPlugins, stubRoutes } from '@/test/mount'

import ConfirmDialog from '@/components/common/ConfirmDialog.vue'

import CreateDialogs from './CreateDialogs.vue'

const inDialog = (selector: string) => document.body.querySelector<HTMLInputElement>(selector)

/** Fills in the name of the open dialog and confirms it. */
async function confirm(name: string): Promise<void> {
  await vi.waitFor(() => expect(inDialog('[data-testid="name-input"] input')).toBeTruthy())
  const input = inDialog('[data-testid="name-input"] input')!
  input.value = name
  input.dispatchEvent(new Event('input'))
  await flushPromises()
  inDialog('[data-testid="name-confirm"]')!.click()
  await flushPromises()
}

describe('CreateDialogs', () => {
  beforeEach(() => {
    setPageQueue(memoryPageQueue())
    const mock = createFetchMock({
      'GET /section/': () => json(sampleTree()),
      'POST /reservations/': () => Promise.reject(new TypeError('offline')),
    })
    setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  })
  afterEach(() => {
    setPageQueue(null)
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it.each([
    [
      'the editor',
      () =>
        void vi
          .spyOn(automerge, 'loadAutomerge')
          .mockRejectedValue(new TypeError('Failed to fetch dynamically imported module')),
      stubRoutes(),
    ],
    [
      'the view of pages',
      () => undefined,
      stubRoutes().map((route) =>
        route.name === 'document'
          ? {
              ...route,
              component: () =>
                Promise.reject(new TypeError('Failed to fetch dynamically imported module')),
            }
          : route,
      ) as ReturnType<typeof stubRoutes>,
    ],
  ])(
    'says offline why a new page needs %s, and creates nothing',
    async (_what, arrange, routes) => {
      arrange()
      const { wrapper } = await mountWithPlugins(CreateDialogs, { routes })
      await useTreeStore().load()
      useLiveStore().connectionLost = true
      useItemActionsStore().newPage(useTreeStore().root!)
      await confirm('Neu')
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain('has not loaded the editor yet'),
      )
      expect(await pageQueue().all()).toEqual([])
      wrapper.unmount()
    },
  )

  it('says that there is no room for a new page offline', async () => {
    const { wrapper } = await mountWithPlugins(CreateDialogs)
    await useTreeStore().load()
    useLiveStore().connectionLost = true
    vi.spyOn(localCopies().store, 'put').mockResolvedValue(false)
    useItemActionsStore().newPage(useTreeStore().root!)
    await confirm('Neu')
    await vi.waitFor(() => expect(document.body.textContent).toContain('No room in this browser'))
    expect(await pageQueue().all()).toEqual([])
    wrapper.unmount()
  })

  it('gives a folder the server refused for its name another one', async () => {
    const { wrapper } = await mountWithPlugins(CreateDialogs)
    await useTreeStore().load()
    useLiveStore().connectionLost = true
    const pages = useLocalPagesStore()
    const id = await pages.createFolder('', 'site')
    await pages.run()
    await pageQueue().patch(id, { state: 'rejected', reason: 'blocked' })
    await pages.refresh()
    useItemActionsStore().renameLocal(pages.record(id)!)
    await confirm(useTreeStore().root!.subsections[0]!.name)
    expect(document.body.textContent).toContain('This name already exists.')
    await confirm('Seiten')
    await vi.waitFor(async () =>
      expect(await pageQueue().get(id)).toMatchObject({ path: 'Seiten', state: 'staged' }),
    )
    wrapper.unmount()
  })

  describe('replacing a file', () => {
    /** Opens the picker for apfel.png; `choose` picks a file in it, `change` is a new version. */
    async function picker() {
      const tree = sampleTree()
      const mock = createFetchMock({ 'GET /section/': () => json(tree) })
      setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
      const { wrapper } = await mountWithPlugins(CreateDialogs)
      await useTreeStore().load()
      const actions = useItemActionsStore()
      const replace = vi.spyOn(useUploadsStore(), 'replace').mockResolvedValue('staged')
      const apfel = () => useTreeStore().get('r-apfel') as ResourceModel
      actions.chooseReplacement(apfel())
      const file = new File(['neu'], 'apfel.png')
      return {
        wrapper,
        replace,
        file,
        apfel,
        choose: async () => {
          const input = wrapper.get('[data-testid="replace-file-input"]')
          Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
          await input.trigger('change')
          await flushPromises()
        },
        change: async (filesize: number) => {
          tree.subsections[0]!.subsections[0]!.resources.find((r) => r.id === 'r-apfel')!.filesize =
            filesize
          await useTreeStore().load()
        },
      }
    }

    it('replaces the version that was there when the picker opened', async () => {
      const { wrapper, replace, file, apfel, choose } = await picker()
      await choose()
      expect(replace).toHaveBeenCalledExactlyOnceWith(apfel(), file)
      wrapper.unmount()
    })

    it('asks again when a new version arrived meanwhile, each time', async () => {
      const { wrapper, replace, file, apfel, choose, change } = await picker()
      await change(4711)
      await choose()
      await vi.waitFor(() => expect(document.body.textContent).toContain('“apfel.png” has changed'))
      expect(replace).not.toHaveBeenCalled()
      // and again, while the question is open
      await change(4712)
      inDialog('[data-testid="confirm-button"]')!.click()
      await flushPromises()
      expect(replace).not.toHaveBeenCalled()
      // the second question is open, not only the first one still on its way out
      const question = () =>
        wrapper.findAllComponents(ConfirmDialog).find((d) => d.props('title').includes('changed'))!
      expect(question().props('modelValue')).toBe(true)
      inDialog('[data-testid="confirm-button"]')!.click()
      await flushPromises()
      expect(apfel().filesize).toBe(4712)
      expect(replace).toHaveBeenCalledExactlyOnceWith(apfel(), file)
      wrapper.unmount()
    })

    it('asks again when only the replace finds the newer version', async () => {
      const { wrapper, replace, file, apfel, choose, change } = await picker()
      replace.mockImplementationOnce(async () => {
        await change(4711)
        return 'changed'
      })
      await choose()
      await vi.waitFor(() => expect(document.body.textContent).toContain('“apfel.png” has changed'))
      expect(replace).toHaveBeenCalledTimes(1)
      inDialog('[data-testid="confirm-button"]')!.click()
      await flushPromises()
      expect(replace).toHaveBeenCalledTimes(2)
      expect(replace).toHaveBeenLastCalledWith(apfel(), file)
      expect(apfel().filesize).toBe(4711)
      wrapper.unmount()
    })
  })
})
