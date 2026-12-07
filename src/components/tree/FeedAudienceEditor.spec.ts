import { flushPromises } from '@vue/test-utils'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type {
  DocumentModel,
  FeedAudience,
  FeedAudiences,
  FeedDocumentAudience,
  SectionModel,
} from '@/api'
import { useAuthStore } from '@/stores/auth'
import type { AudienceItem } from '@/stores/feedAudiences'
import { useFeedAudiencesStore } from '@/stores/feedAudiences'
import { useTreeStore } from '@/stores/tree'
import { createFetchMock, json } from '@/test/fetchMock'
import { sampleTree, user } from '@/test/fixtures'
import { mountWithPlugins } from '@/test/mount'

import FeedAudienceEditor from './FeedAudienceEditor.vue'

const person = (accountId: string, displayName: string) => ({
  accountId,
  displayName,
  color: '#123456',
  avatar: null,
})
const accounts = [person('u-anna', 'Anna'), person('ben', 'Ben'), person('cleo', 'Cleo')]
const restricted = (sectionId: string, path: string, accountIds: string[]): FeedAudience => ({
  sectionId,
  path,
  everyone: false,
  accountIds,
})

interface Options {
  audiences?: FeedAudience[]
  documents?: FeedDocumentAudience[]
  role?: 'editor' | 'reader'
  pages?: boolean
  item?: string
}

async function setup({
  audiences = [],
  documents = [],
  role = 'editor',
  pages = true,
  item = 's-kuchen',
}: Options = {}) {
  let state: FeedAudiences = {
    audiences,
    documents,
    accounts: role === 'reader' ? [] : accounts,
  }
  const answer = (kind: 'section' | 'document', id: string, body: string | null) => {
    const own =
      body === null ? null : (JSON.parse(body) as { everyone?: boolean; accountIds?: string[] })
    const setting = { everyone: own?.everyone === true, accountIds: own?.accountIds ?? [] }
    if (kind === 'section') {
      const rest = state.audiences.filter((a) => a.sectionId !== id)
      state = {
        ...state,
        audiences: own ? [...rest, { sectionId: id, path: id, ...setting }] : rest,
      }
    } else {
      const rest = (state.documents ?? []).filter((a) => a.documentId !== id)
      state = {
        ...state,
        documents: own ? [...rest, { documentId: id, path: id, ...setting }] : rest,
      }
    }
    return json(state)
  }
  const mock = createFetchMock({
    'GET /server-info/': () =>
      json({ name: 'Wiki', features: pages ? ['feed-audience', 'feed-audience-documents'] : [] }),
    'GET /section/': () => json(sampleTree()),
    'GET /feed/audiences/': () => json(state),
    'PUT /section/s-kuchen/feed-audience/': (r) => answer('section', 's-kuchen', String(r.body)),
    'DELETE /section/s-kuchen/feed-audience/': () => answer('section', 's-kuchen', null),
    'PUT /document/d-apfel/feed-audience/': (r) => answer('document', 'd-apfel', String(r.body)),
    'DELETE /document/d-apfel/feed-audience/': () => answer('document', 'd-apfel', null),
  })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  useAuthStore().signedIn(user({ role }))
  const tree = useTreeStore()
  await tree.load()
  const store = useFeedAudiencesStore()
  await store.load()
  await flushPromises()
  const target = tree.get(item) as AudienceItem
  const result = await mountWithPlugins(FeedAudienceEditor, {
    pinia: getActivePinia(),
    props: { item: target },
  })
  await flushPromises()
  return { ...result, mock, store, tree, target }
}

const choice = (wrapper: Awaited<ReturnType<typeof setup>>['wrapper'], value: string) =>
  wrapper.get(`[data-testid="feed-audience-${value}"]`)
const chips = (wrapper: Awaited<ReturnType<typeof setup>>['wrapper']) =>
  wrapper.findAll('[data-testid="feed-audience-account"]')
const shown = (wrapper: Awaited<ReturnType<typeof setup>>['wrapper']) =>
  chips(wrapper).map((c) => c.attributes('aria-pressed') === 'true')
const lastBody = (mock: Awaited<ReturnType<typeof setup>>['mock']) =>
  JSON.parse(String(mock.requests.at(-1)!.body)) as unknown

describe('FeedAudienceEditor', () => {
  beforeEach(() => setActivePinia(createPinia()))
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('names the folder it inherits from, and shows whom it gives', async () => {
    const { wrapper } = await setup({
      audiences: [restricted('s-rezepte', 'Rezepte', ['u-anna', 'ben'])],
    })
    expect(choice(wrapper, 'inherit').classes()).toContain('v-btn--active')
    expect(wrapper.get('[data-testid="feed-audience-inherited"]').text()).toBe(
      'From Rezepte: Anna, Ben',
    )
    expect(shown(wrapper)).toEqual([true, true, false])
    // what it inherits is not changed chip by chip
    expect(chips(wrapper).every((c) => c.classes().includes('v-chip--disabled'))).toBe(true)
    wrapper.unmount()
  })

  it('saves each tap: people starts with what it inherits, then everyone, then inherit', async () => {
    const { wrapper, mock, store, target } = await setup({
      audiences: [restricted('s-rezepte', 'Rezepte', ['u-anna', 'ben'])],
    })
    await choice(wrapper, 'people').trigger('click')
    await flushPromises()
    expect(lastBody(mock)).toEqual({ accountIds: ['u-anna', 'ben'] })
    expect(store.ownSetting('s-kuchen')).toEqual(['u-anna', 'ben'])

    await chips(wrapper)[1]!.trigger('click')
    await flushPromises()
    expect(lastBody(mock)).toEqual({ accountIds: ['u-anna'] })
    expect(shown(wrapper)).toEqual([true, false, false])

    // without anyone: nobody sees it
    await chips(wrapper)[0]!.trigger('click')
    await flushPromises()
    expect(lastBody(mock)).toEqual({ accountIds: [] })
    expect(wrapper.get('[data-testid="feed-audience-nobody-text"]').text()).toBe(
      'Nobody sees the activity.',
    )
    expect(store.hint(target)).toBe('Activity shown to nobody')

    await choice(wrapper, 'everyone').trigger('click')
    await flushPromises()
    expect(lastBody(mock)).toEqual({ everyone: true })
    expect(store.isRestricted(target)).toBe(false)

    await choice(wrapper, 'inherit').trigger('click')
    await flushPromises()
    expect(mock.requests.at(-1)!.method).toBe('DELETE')
    expect(store.ownSetting('s-kuchen')).toBeUndefined()
    expect(store.isRestricted(target)).toBe(true)
    wrapper.unmount()
  })

  it('starts people with this account when it inherits everyone', async () => {
    const { wrapper, mock } = await setup()
    expect(wrapper.get('[data-testid="feed-audience-inherited"]').text()).toBe(
      'From the wiki: everyone',
    )
    await choice(wrapper, 'people').trigger('click')
    await flushPromises()
    expect(lastBody(mock)).toEqual({ accountIds: ['u-anna'] })
    wrapper.unmount()
  })

  it('gives a page its own setting, over that of its folder', async () => {
    const { wrapper, mock, store } = await setup({
      audiences: [restricted('s-kuchen', 'Rezepte/Kuchen', ['ben'])],
      item: 'd-apfel',
    })
    const apfel = useTreeStore().get('d-apfel') as DocumentModel
    expect(wrapper.get('[data-testid="feed-audience-inherited"]').text()).toBe(
      'From Rezepte/Kuchen: Ben',
    )
    expect(store.resolve(apfel).from?.id).toBe('s-kuchen')
    await choice(wrapper, 'everyone').trigger('click')
    await flushPromises()
    expect(new URL(mock.requests.at(-1)!.url).pathname).toBe('/document/d-apfel/feed-audience/')
    expect(store.isRestricted(apfel)).toBe(false)
    wrapper.unmount()
  })

  it('leaves pages to their folder on a server without page settings', async () => {
    const { wrapper, store } = await setup({
      audiences: [restricted('s-kuchen', 'Rezepte/Kuchen', ['ben'])],
      documents: [{ documentId: 'd-apfel', path: 'x', everyone: true, accountIds: [] }],
      pages: false,
      item: 'd-apfel',
    })
    expect(store.isRestricted(useTreeStore().get('d-apfel') as DocumentModel)).toBe(true)
    expect(wrapper.find('[data-testid="feed-audience-choice"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="feed-audience-readonly"]').text()).toContain('Ben')
    wrapper.unmount()
  })

  it('shows readers whom and from where, without the choice', async () => {
    const { wrapper } = await setup({
      audiences: [restricted('s-rezepte', 'Rezepte', ['u-anna', 'ben'])],
      role: 'reader',
    })
    expect(wrapper.find('[data-testid="feed-audience-choice"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="feed-audience-readonly"]').text()).toMatch(
      /2 accounts\s+· from Rezepte$/,
    )
    wrapper.unmount()
  })

  it('describes an audience by count for readers, who get no accounts', () => {
    setActivePinia(createPinia())
    const store = useFeedAudiencesStore()
    expect(store.describe('everyone')).toBe('Everyone')
    expect(store.describe(['x', 'y'])).toBe('2 accounts')
    expect(store.describe(['x'])).toBe('1 account')
    expect(store.describe([])).toBe('Nobody')
  })

  it('names the accounts it knows and counts the others', async () => {
    const { wrapper, store } = await setup()
    expect(store.describe(['u-anna', 'gone'])).toBe('Anna and 1 other account')
    expect(store.describe(['u-anna', 'ben'])).toBe('Anna, Ben')
    expect(store.hint(useTreeStore().get('s-kuchen') as SectionModel)).toBeUndefined()
    wrapper.unmount()
  })
})
