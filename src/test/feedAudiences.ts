import { flushPromises } from '@vue/test-utils'

import { ApiClient, setApiClient } from '@/api'
import type { FeedAudience, FeedAudiences, FeedDocumentAudience } from '@/api'
import { useAuthStore } from '@/stores/auth'
import { useFeedAudiencesStore } from '@/stores/feedAudiences'
import { useTreeStore } from '@/stores/tree'

import { createFetchMock, json } from './fetchMock'
import type { RecordedRequest } from './fetchMock'
import { sampleTree, user } from './fixtures'

/** Accounts of the feed audiences of the tests. */
export const audienceAccounts = ['u-anna', 'ben', 'cleo', 'dora', 'emil'].map((accountId) => ({
  accountId,
  displayName: accountId === 'u-anna' ? 'Anna' : accountId[0]!.toUpperCase() + accountId.slice(1),
  color: '#123456',
  avatar: null,
}))

/** The setting of a folder: some accounts, or `everyone`. */
export function folderAudience(sectionId: string, audience: 'everyone' | string[]): FeedAudience {
  return audience === 'everyone'
    ? { sectionId, path: sectionId, everyone: true, accountIds: [] }
    : { sectionId, path: sectionId, everyone: false, accountIds: audience }
}

/** What the server has after a write to a folder or page: `body` as sent, null to remove it. */
export function withAudience(
  state: FeedAudiences,
  kind: 'section' | 'document',
  id: string,
  body: string | null,
): FeedAudiences {
  const own =
    body === null ? null : (JSON.parse(body) as { everyone?: boolean; accountIds?: string[] })
  const setting = { everyone: own?.everyone === true, accountIds: own?.accountIds ?? [] }
  if (kind === 'section') {
    const rest = state.audiences.filter((a) => a.sectionId !== id)
    return { ...state, audiences: own ? [...rest, { sectionId: id, path: id, ...setting }] : rest }
  }
  const rest = (state.documents ?? []).filter((a) => a.documentId !== id)
  return { ...state, documents: own ? [...rest, { documentId: id, path: id, ...setting }] : rest }
}

/** A request the test lets go when it wants, with what the server answers then. */
export interface HeldRequest {
  request: RecordedRequest
  release: () => void
  /** Answers with an error; `applied`: after the server made the change all the same. */
  fail: (status?: number, applied?: boolean) => void
}

/**
 * A server with feed audiences of folders and pages (`feed-audience-documents`) for the sample
 * tree, signed in as Anna. Writes apply when they answer; with `hold`, they wait for the test.
 */
export async function audienceServer({
  audiences = [] as FeedAudience[],
  documents = [] as FeedDocumentAudience[],
  role = 'editor' as 'editor' | 'reader',
  hold = false,
} = {}) {
  let state: FeedAudiences = {
    audiences,
    documents,
    accounts: role === 'reader' ? [] : audienceAccounts,
  }
  const held: HeldRequest[] = []

  function apply(request: RecordedRequest): void {
    const [, kind, id] = new URL(request.url).pathname.split('/') as [
      string,
      'section' | 'document',
      string,
    ]
    state = withAudience(state, kind, id, request.method === 'DELETE' ? null : String(request.body))
  }

  function write(request: RecordedRequest): Response | Promise<Response> {
    if (!hold) {
      apply(request)
      return json(state)
    }
    return new Promise<Response>((answer) =>
      held.push({
        request,
        release: () => {
          apply(request)
          answer(json(state))
        },
        fail: (status = 504, applied = false) => {
          if (applied) apply(request)
          answer(json({ message: 'failed' }, status))
        },
      }),
    )
  }

  const routes: Record<string, (r: RecordedRequest) => Response | Promise<Response>> = {
    'GET /server-info/': () =>
      json({ name: 'Wiki', features: ['feed-audience', 'feed-audience-documents'] }),
    'GET /section/': () => json(sampleTree()),
    'GET /feed/audiences/': () => json(state),
  }
  for (const id of ['s-rezepte', 's-kuchen', 's-urlaub']) {
    routes[`PUT /section/${id}/feed-audience/`] = write
    routes[`DELETE /section/${id}/feed-audience/`] = write
  }
  for (const id of ['d-apfel', 'd-suppe']) {
    routes[`PUT /document/${id}/feed-audience/`] = write
    routes[`DELETE /document/${id}/feed-audience/`] = write
  }
  const mock = createFetchMock(routes)
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  useAuthStore().signedIn(user({ role }))
  const tree = useTreeStore()
  await tree.load()
  const store = useFeedAudiencesStore()
  await store.load()
  await flushPromises()

  return {
    mock,
    store,
    tree,
    held,
    get state() {
      return state
    },
    set state(next: FeedAudiences) {
      state = next
    },
    /** The writes sent, as `METHOD path body`. */
    writes: () =>
      mock.requests
        .filter((r) => r.method !== 'GET')
        .map((r) => `${r.method} ${new URL(r.url).pathname} ${r.body ?? ''}`.trim()),
    /** How often the audiences were loaded. */
    loads: () => mock.requests.filter((r) => new URL(r.url).pathname === '/feed/audiences/').length,
  }
}
