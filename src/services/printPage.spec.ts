import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { ResourceModel } from '@/api'
import { createFetchMock } from '@/test/fetchMock'

import { isPhoto, printDocumentHtml, printImageUrl } from './printPage'
import { clearResourceUrls, resourceObjectUrl } from './resourceUrls'
import { clearThumbnails } from './thumbnails'

const resource = (fields: Partial<ResourceModel>): ResourceModel => ({
  type: 'resource',
  id: 'r1',
  name: 'garden.jpg',
  filesize: 3_000_000,
  modtime: 'a',
  mimeType: 'image/jpeg',
  kind: 'image',
  thumbnail: true,
  ...fields,
})

function api() {
  const mock = createFetchMock({
    'GET /resource/r1/content/': () => new Response('original'),
    'GET /resource/r1/thumbnail/': () => new Response('small'),
  })
  setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
  return mock
}

describe('isPhoto', () => {
  it('takes images with a thumbnail that are no line art', () => {
    expect(isPhoto(resource({}))).toBe(true)
    expect(isPhoto(resource({ name: 'x.webp', mimeType: 'image/webp' }))).toBe(true)
    expect(isPhoto(resource({ name: 'plan.png', mimeType: 'image/png' }))).toBe(false)
    expect(isPhoto(resource({ name: 'anim.gif', mimeType: 'image/gif' }))).toBe(false)
    expect(isPhoto(resource({ name: 'logo.svg', mimeType: 'image/svg+xml' }))).toBe(false)
    expect(isPhoto(resource({ thumbnail: false }))).toBe(false)
    expect(isPhoto(resource({ name: 'part.stl', kind: 'other', model: true }))).toBe(false)
  })
})

describe('printImageUrl', () => {
  let made = 0
  beforeEach(() => {
    made = 0
    URL.createObjectURL = vi.fn(() => `blob:${++made}`)
    URL.revokeObjectURL = vi.fn()
  })
  afterEach(() => {
    clearResourceUrls()
    clearThumbnails()
  })

  const paths = (mock: ReturnType<typeof api>) =>
    mock.requests.map((r) => new URL(r.url).pathname + new URL(r.url).search)

  it('prints a photo as the 1024 px thumbnail', async () => {
    const mock = api()
    expect(await printImageUrl(resource({}))).toBe('blob:1')
    expect(paths(mock)).toEqual(['/resource/r1/thumbnail/?size=1024'])
  })

  it('takes the original when it is downloaded already', async () => {
    const mock = api()
    const original = await resourceObjectUrl(resource({}))
    expect(await printImageUrl(resource({}))).toBe(original)
    expect(paths(mock)).toEqual(['/resource/r1/content/'])
  })

  it('prints line art as the original', async () => {
    const mock = api()
    await printImageUrl(resource({ name: 'plan.png', mimeType: 'image/png' }))
    expect(paths(mock)).toEqual(['/resource/r1/content/'])
  })
})

describe('printDocumentHtml', () => {
  it('renders the page with both stylesheets and holds its images back', () => {
    const html = printDocumentHtml(
      '# Küche\n\n![Plan](plan.png) ![Web](https://x.de/a.png)',
      'A <b>',
      'de',
    )
    const doc = new DOMParser().parseFromString(html, 'text/html')
    expect(doc.documentElement.lang).toBe('de')
    expect(doc.title).toBe('A <b>')
    expect(doc.querySelectorAll('style')).toHaveLength(2)
    const root = doc.querySelector('article.markdown-preview')!
    expect(root.querySelector('h2')?.textContent).toBe('Küche¶')
    const images = [...root.querySelectorAll('img')]
    expect(images.map((img) => img.getAttribute('src'))).toEqual([null, null])
    expect(images.map((img) => img.dataset.resourceSrc)).toEqual(['plan.png', 'https://x.de/a.png'])
  })
})
