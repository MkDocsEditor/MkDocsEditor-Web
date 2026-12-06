import { flushPromises } from '@vue/test-utils'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { FeedAudience, FeedAudiences, SectionModel } from '@/api'
import { useAuthStore } from '@/stores/auth'
import { useFeedAudiencesStore } from '@/stores/feedAudiences'
import { useTreeStore } from '@/stores/tree'
import { createFetchMock, json } from '@/test/fetchMock'
import { sampleTree, user } from '@/test/fixtures'
import { mountWithPlugins } from '@/test/mount'

import FeedAudienceDialog from './FeedAudienceDialog.vue'

const q = (selector: string) => document.querySelector<HTMLElement>(selector)
const qa = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]
const person = (accountId: string, displayName: string) => ({
  accountId,
  displayName,
  color: '#123456',
  avatar: null,
})
const accounts = [person('anna', 'Anna'), person('ben', 'Ben'), person('cleo', 'Cleo')]
const restricted = (sectionId: string, path: string, accountIds: string[]): FeedAudience => ({
  sectionId,
  path,
  everyone: false,
  accountIds,
})

async function setup(audiences: FeedAudience[]) {
  let state: FeedAudiences = { audiences, accounts }
  const mock = createFetchMock({
    'GET /section/': () => json(sampleTree()),
    'GET /feed/audiences/': () => json(state),
    'PUT /section/s-kuchen/feed-audience/': (request) => {
      const body = JSON.parse(String(request.body)) as { everyone?: boolean; accountIds?: string[] }
      const own = {
        sectionId: 's-kuchen',
        path: 'Rezepte/Kuchen',
        everyone: body.everyone === true,
        accountIds: body.accountIds ?? [],
      }
      state = {
        ...state,
        audiences: [...state.audiences.filter((a) => a.sectionId !== 's-kuchen'), own],
      }
      return json(state)
    },
    'DELETE /section/s-kuchen/feed-audience/': () => {
      state = { ...state, audiences: state.audiences.filter((a) => a.sectionId !== 's-kuchen') }
      return json(state)
    },
  })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  useAuthStore().signedIn(user({ role: 'editor' }))
  const tree = useTreeStore()
  await tree.load()
  const store = useFeedAudiencesStore()
  await store.load()
  const result = await mountWithPlugins(FeedAudienceDialog, { pinia: getActivePinia() })
  store.open(tree.get('s-kuchen') as SectionModel)
  await flushPromises()
  return { ...result, mock, store, tree }
}

const radio = (value: string) =>
  q(`[data-testid="feed-audience-${value}"] input`) as HTMLInputElement

async function save(): Promise<void> {
  q('[data-testid="feed-audience-save"]')!.click()
  await flushPromises()
}

describe('FeedAudienceDialog', () => {
  beforeEach(() => setActivePinia(createPinia()))
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('shows what a folder inherits and where from', async () => {
    const { wrapper, store, tree } = await setup([
      restricted('s-rezepte', 'Rezepte', ['anna', 'ben']),
    ])
    expect(radio('inherit').checked).toBe(true)
    expect(q('[data-testid="feed-audience-inherit"]')!.textContent).toContain(
      'Inherited from Rezepte: only Anna, Ben',
    )
    expect(store.isRestricted(tree.get('s-kuchen') as SectionModel)).toBe(true)
    wrapper.unmount()
  })

  it('sets some accounts, opens a folder up again for everyone, and inherits again', async () => {
    const { wrapper, mock, store, tree } = await setup([
      restricted('s-rezepte', 'Rezepte', ['anna', 'ben']),
    ])
    const kuchen = tree.get('s-kuchen') as SectionModel

    radio('only').click()
    await flushPromises()
    // starts with what it inherits
    const boxes = () =>
      qa('[data-testid="feed-audience-account"] input').map((i) => (i as HTMLInputElement).checked)
    expect(boxes()).toEqual([true, true, false])
    qa('[data-testid="feed-audience-account"]')[1]!.click()
    await flushPromises()
    await save()
    expect(JSON.parse(String(mock.requests.at(-1)!.body))).toEqual({ accountIds: ['anna'] })
    expect(store.ownSetting('s-kuchen')).toEqual(['anna'])
    expect(store.editing).toBeNull()

    store.open(kuchen)
    await flushPromises()
    expect(radio('only').checked).toBe(true)
    radio('everyone').click()
    await flushPromises()
    await save()
    expect(JSON.parse(String(mock.requests.at(-1)!.body))).toEqual({ everyone: true })
    expect(store.isRestricted(kuchen)).toBe(false)

    store.open(kuchen)
    await flushPromises()
    radio('inherit').click()
    await flushPromises()
    await save()
    expect(mock.requests.at(-1)!.method).toBe('DELETE')
    expect(store.ownSetting('s-kuchen')).toBeUndefined()
    expect(store.isRestricted(kuchen)).toBe(true)
    wrapper.unmount()
  })

  it('needs at least one account', async () => {
    const { wrapper } = await setup([])
    expect(q('[data-testid="feed-audience-inherit"]')!.textContent).toContain('Inherited: everyone')
    radio('only').click()
    await flushPromises()
    expect(q('[data-testid="feed-audience-save"]')!.hasAttribute('disabled')).toBe(true)
    wrapper.unmount()
  })

  it('describes an audience by count for readers, who get no accounts', () => {
    setActivePinia(createPinia())
    const store = useFeedAudiencesStore()
    expect(store.describe('everyone')).toBe('everyone')
    expect(store.describe(['x', 'y'])).toBe('only 2 accounts')
    expect(store.describe(['x'])).toBe('only 1 account')
  })

  it('names the accounts it knows and counts the others', async () => {
    const { wrapper, store } = await setup([])
    expect(store.describe(['anna', 'gone'])).toBe('only Anna and 1 other account')
    expect(store.describe(['anna', 'ben'])).toBe('only Anna, Ben')
    wrapper.unmount()
  })
})
