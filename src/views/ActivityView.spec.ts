import { flushPromises } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { FeedEntry } from '@/api'
import { resetServerFeatures } from '@/services/serverFeatures'
import { useTreeStore } from '@/stores/tree'
import { createFetchMock, json } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'
import { mountWithPlugins } from '@/test/mount'

import ActivityView from './ActivityView.vue'

const anna = { accountId: 'anna', displayName: 'Anna', color: '#123456', avatar: null }

const entry = (id: string, more: Partial<FeedEntry>): FeedEntry => ({
  id,
  time: '2026-11-29T10:00:00Z',
  kind: 'edited',
  itemType: 'document',
  path: `${id}.md`,
  authors: [anna],
  ...more,
})

describe('ActivityView', () => {
  it('shows all changes without filters; those of pages that are gone lead nowhere', async () => {
    resetServerFeatures()
    const entries = [
      entry('here', { documentId: 'd-apfel', path: 'Rezepte/Kuchen/Apfelkuchen.md' }),
      entry('gone', { kind: 'deleted', path: 'Weg.md' }),
      entry('folder', { kind: 'created', itemType: 'section', path: 'Rezepte' }),
    ]
    const mock = createFetchMock({
      'GET /server-info/': () => json({ name: 'Wiki', features: ['feed-filters'] }),
      'GET /section/': () => json(sampleTree()),
      'GET /feed/': () => json({ entries, next: null }),
    })
    setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
    const { wrapper } = await mountWithPlugins(ActivityView)
    await useTreeStore().load()
    await flushPromises()

    const feed = mock.requests.filter((r) => r.url.includes('/feed'))
    expect(feed.map((r) => new URL(r.url).search)).toEqual(['?limit=30'])
    const rows = wrapper.findAll('[data-testid="feed-entry"]')
    expect(rows).toHaveLength(3)
    expect(rows[0]!.attributes('href')).toMatch(/^\/document\/d-apfel/)
    expect(rows[1]!.attributes('href')).toBeUndefined()
    expect(rows[2]!.attributes('href')).toMatch(/^\/section\//)
    wrapper.unmount()
  })
})
