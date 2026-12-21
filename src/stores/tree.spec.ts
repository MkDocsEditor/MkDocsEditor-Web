import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'

import { ApiClient, setApiClient } from '@/api'
import type { SectionModel } from '@/api'
import { createFetchMock, json } from '@/test/fetchMock'
import { sampleTree } from '@/test/fixtures'

import { useTreeStore } from './tree'
import {
  ancestorsOf,
  indexDocumentOf,
  indexTree,
  linkTargetOf,
  linkedPath,
  pathOf,
  resolveRelative,
  searchTree,
  sortByName,
} from '@/services/treeIndex'

describe('tree helpers', () => {
  const index = indexTree(sampleTree())

  it('indexes every item and its parent', () => {
    expect(index.items.size).toBe(10)
    expect(index.parents.get('d-apfel')).toBe('s-kuchen')
    expect(index.parents.get('s-kuchen')).toBe('s-rezepte')
    expect(index.parents.has('root')).toBe(false)
  })

  it('builds paths when the backend sends none, and uses them when it does', () => {
    expect(pathOf(index, 'd-apfel')).toBe('Rezepte/Kuchen/Apfelkuchen.md')
    expect(pathOf(index, 'r-plan')).toBe('Rezepte/Kuchen/Plan (alt).pdf')
    expect(pathOf(index, 's-rezepte')).toBe('Rezepte')
    expect(pathOf(index, 'root')).toBe('')
    const tree = sampleTree()
    tree.documents[0]!.path = 'custom/index.md'
    expect(pathOf(indexTree(tree), 'd-index')).toBe('custom/index.md')
  })

  it('finds the index document of a section', () => {
    const root = index.items.get('root') as SectionModel
    expect(indexDocumentOf(root)?.id).toBe('d-index')
    expect(linkTargetOf(index, root)).toEqual({ type: 'section', path: '', index: 'index.md' })
    const kuchen = index.items.get('s-kuchen') as SectionModel
    expect(linkTargetOf(index, kuchen)).toEqual({
      type: 'section',
      path: 'Rezepte/Kuchen',
      index: '',
    })
  })

  it('lists ancestors from the root down', () => {
    expect(ancestorsOf(index, 'd-apfel').map((s) => s.id)).toEqual([
      'root',
      's-rezepte',
      's-kuchen',
    ])
    expect(ancestorsOf(index, 'root')).toEqual([])
  })

  it('searches case and accent insensitive, documents first', () => {
    expect(searchTree(index, 'KURBIS').map((h) => h.item.id)).toEqual(['d-suppe'])
    expect(searchTree(index, 'kuchen').map((h) => h.item.id)).toEqual(['d-apfel', 's-kuchen'])
    expect(searchTree(index, 'apfel kuchen')[0]?.path).toEqual(['Rezepte', 'Kuchen'])
    expect(searchTree(index, '   ')).toEqual([])
    expect(searchTree(index, 'docs')).toEqual([])
  })

  it('finds the wiki path a relative link points to', () => {
    expect(linkedPath('Rezepte/Kuchen', 'neu.png')).toBe('Rezepte/Kuchen/neu.png')
    expect(linkedPath('Rezepte/Kuchen', '../Brot/Bild%201.png#x')).toBe('Rezepte/Brot/Bild 1.png')
    expect(linkedPath('Rezepte', './a/./b.png?v=1')).toBe('Rezepte/a/b.png')
    expect(linkedPath('', 'logo.png')).toBe('logo.png')
    expect(linkedPath('Rezepte', '/img/logo.png')).toBe('img/logo.png')
    expect(linkedPath('Rezepte', '../../out.png')).toBeNull()
    expect(linkedPath('Rezepte', 'https://example.com/a.png')).toBeNull()
    expect(linkedPath('Rezepte', '#anker')).toBeNull()
    expect(linkedPath('Rezepte', '%E0%A4%A.png')).toBeNull()
  })

  it('sorts names naturally', () => {
    const names = sortByName([{ name: 'b10' }, { name: 'B2' }, { name: 'a' }]).map((x) => x.name)
    expect(names).toEqual(['a', 'B2', 'b10'])
  })
})

describe('tree store', () => {
  beforeEach(() => setActivePinia(createPinia()))

  function backend() {
    let tree = sampleTree()
    const mock = createFetchMock({
      'GET /section/': () => json(tree),
      'POST /document/': () => {
        tree = sampleTree()
        tree.documents.push({
          type: 'document',
          id: 'd-new',
          name: 'Neu',
          filesize: 0,
          modtime: '',
        })
        return json(tree.documents.at(-1))
      },
      'POST /resource/root/logo%20(2).png/': () => {
        tree.resources.push({
          type: 'resource',
          id: 'r2',
          name: 'logo (2).png',
          filesize: 1,
          modtime: '',
        })
        return json(tree.resources.at(-1))
      },
      'POST /resource/root/logo%20(3).png/': () => {
        tree.resources.push({
          type: 'resource',
          id: 'r3',
          name: 'logo (3).png',
          filesize: 1,
          modtime: '',
        })
        return json(tree.resources.at(-1))
      },
      'DELETE /section/s-urlaub/': () => {
        tree = sampleTree()
        tree.subsections.pop()
        return new Response(null, { status: 200 })
      },
    })
    setApiClient(new ApiClient({ baseUrl: 'http://b', fetchFn: mock.fetchFn }))
    return mock
  }

  it('loads once for concurrent callers and offers lookups', async () => {
    const { requests } = backend()
    const store = useTreeStore()
    await Promise.all([store.load(), store.load(), store.ensureLoaded()])
    expect(requests).toHaveLength(1)
    expect(store.document('d-apfel')?.name).toBe('Apfelkuchen')
    expect(store.section('d-apfel')).toBeUndefined()
    expect(store.parentOf('d-apfel')?.id).toBe('s-kuchen')
    expect(store.ancestors('d-apfel')).toHaveLength(3)
  })

  it('reloads the tree after changes', async () => {
    backend()
    const store = useTreeStore()
    await store.load()
    const doc = await store.createDocument('root', 'Neu')
    expect(doc.id).toBe('d-new')
    expect(store.document('d-new')).toBeDefined()
    await store.deleteSection('s-urlaub')
    expect(store.section('s-urlaub')).toBeUndefined()
  })

  it('shows files that are only in this browser in their folders, the tree files first', async () => {
    backend()
    const store = useTreeStore()
    await store.load()
    const staged = (id: string, path: string) => ({
      type: 'resource' as const,
      id,
      name: path.split('/').pop()!,
      path,
      filesize: 1,
      modtime: '',
      pending: { reservationId: id, state: 'staged' as const },
    })
    store.setPending([
      staged('staged:a', 'Rezepte/Kuchen/neu.png'),
      // the tree has a file of that name: it wins
      staged('staged:b', 'Rezepte/Kuchen/apfel.png'),
      // a folder the tree does not have
      staged('staged:c', 'Nowhere/x.png'),
    ])
    expect(store.parentOf('staged:a')?.id).toBe('s-kuchen')
    expect(store.resolve('s-kuchen', 'neu.png')?.id).toBe('staged:a')
    expect(store.resolve('s-kuchen', 'apfel.png')?.id).toBe('r-apfel')
    expect(store.get('staged:c')).toBeUndefined()
    // sections without new files stay the same objects
    const urlaub = store.section('s-urlaub')
    store.setPending([staged('staged:a', 'Rezepte/Kuchen/neu.png')])
    expect(store.section('s-urlaub')).toBe(urlaub)
    store.setPending([])
    expect(store.get('staged:a')).toBeUndefined()
  })

  it('shows pages and folders of this browser in their folders, also nested, with files in them', async () => {
    backend()
    const store = useTreeStore()
    await store.load()
    const local = (id: string) => ({ reservationId: id, state: 'staged' as const })
    store.setLocal([
      { type: 'section', id: 'f-neu', path: 'Rezepte/Neu', local: local('f-neu') },
      { type: 'document', id: 'p-a', path: 'Rezepte/Neu/Seite.md', local: local('p-a') },
      { type: 'document', id: 'p-b', path: 'Rezepte/Kuchen/Torte.md', local: local('p-b') },
      // the tree has a page of that name: it wins
      { type: 'document', id: 'p-c', path: 'Rezepte/Kuchen/Apfelkuchen.md', local: local('p-c') },
      // a folder of the tree's name takes what is below it
      { type: 'section', id: 'f-kuchen', path: 'Rezepte/Kuchen', local: local('f-kuchen') },
    ])
    store.setPending([
      {
        type: 'resource',
        id: 'staged:x',
        name: 'bild.png',
        path: 'Rezepte/Neu/bild.png',
        filesize: 1,
        modtime: '',
        pending: { reservationId: 'x', state: 'staged' },
      },
    ])
    expect(store.parentOf('f-neu')?.id).toBe('s-rezepte')
    expect(store.parentOf('p-a')?.id).toBe('f-neu')
    expect(store.parentOf('staged:x')?.id).toBe('f-neu')
    expect(store.document('p-a')).toMatchObject({ name: 'Seite', local: { reservationId: 'p-a' } })
    expect(store.parentOf('p-b')?.id).toBe('s-kuchen')
    expect(store.get('p-c')).toBeUndefined()
    expect(store.get('f-kuchen')).toBeUndefined()
    expect(store.path('p-a')).toBe('Rezepte/Neu/Seite.md')
    store.setLocal([])
    store.setPending([])
    expect(store.get('p-a')).toBeUndefined()
  })

  it('shows a new version in place of its file, and leaves out files deleted here', async () => {
    backend()
    const store = useTreeStore()
    await store.load()
    const before = store.get('r-apfel')
    store.setPending([
      {
        type: 'resource',
        id: 'r-apfel',
        name: 'apfel.png',
        path: 'Rezepte/Kuchen/apfel.png',
        filesize: 1234,
        modtime: '',
        pending: { reservationId: 'r-1', state: 'staged', replaces: 'r-apfel' },
      },
    ])
    const replaced = store.get('r-apfel')
    expect(replaced?.type === 'resource' && replaced.pending?.replaces).toBe('r-apfel')
    expect(replaced?.type === 'resource' && replaced.filesize).toBe(1234)
    expect(store.section('s-kuchen')!.resources.filter((r) => r.name === 'apfel.png')).toHaveLength(
      1,
    )
    store.setPending([])
    expect(store.get('r-apfel')).toEqual(before)

    store.setHidden([{ id: 'r-apfel', path: 'Rezepte/Kuchen/apfel.png' }])
    expect(store.get('r-apfel')).toBeUndefined()
    store.setHidden([])
    expect(store.get('r-apfel')).toBeDefined()
  })

  it('resolves a link to a file the server placed elsewhere at the path it was written with', async () => {
    backend()
    const store = useTreeStore()
    await store.load()
    store.setPending([
      {
        type: 'resource',
        id: 'final-1',
        name: 'neu-2.png',
        path: 'Rezepte/Kuchen/neu-2.png',
        filesize: 1,
        modtime: '',
        pending: {
          reservationId: 'r-1',
          state: 'uploading',
          requestedPath: 'Rezepte/Kuchen/neu.png',
        },
      },
    ])
    expect(store.resolve('s-kuchen', 'neu-2.png')?.id).toBe('final-1')
    expect(store.resolve('s-kuchen', 'neu.png')?.id).toBe('final-1')
    expect(store.resolve('s-kuchen', 'anders.png')).toBeUndefined()
  })

  it('takes the own file for a link of its page until the page links to its new path', async () => {
    backend()
    const store = useTreeStore()
    await store.load()
    store.setPending([
      {
        type: 'resource',
        id: 'final-1',
        name: 'apfel-2.png',
        path: 'Rezepte/Kuchen/apfel-2.png',
        filesize: 1,
        modtime: '',
        pending: {
          reservationId: 'r-1',
          state: 'uploading',
          // someone else's apfel.png came first
          requestedPath: 'Rezepte/Kuchen/apfel.png',
          documentIds: ['d-apfel'],
        },
      },
    ])
    // the page that got the link: the own file, not the other one at the old path
    const before = store.pageLinks('d-apfel', ['apfel.png'])
    expect(store.resolve('s-kuchen', 'apfel.png', before)?.id).toBe('final-1')
    // other pages mean the file that is there
    const other = store.pageLinks('d-other', ['apfel.png'])
    expect(store.resolve('s-kuchen', 'apfel.png', other)?.id).toBe('r-apfel')
    expect(store.resolve('s-kuchen', 'apfel.png')?.id).toBe('r-apfel')
    // the server rewrote the page's links: a link to apfel.png means that file again
    const after = store.pageLinks('d-apfel', ['apfel-2.png', 'apfel.png'])
    expect(store.resolve('s-kuchen', 'apfel-2.png', after)?.id).toBe('final-1')
    expect(store.resolve('s-kuchen', 'apfel.png', after)?.id).toBe('r-apfel')
  })

  it('ignores the same pending files a second time', async () => {
    backend()
    const store = useTreeStore()
    await store.load()
    const before = store.root
    store.setPending([])
    expect(store.root).toBe(before)
  })

  it('keeps the error of a failed load', async () => {
    setApiClient(
      new ApiClient({
        baseUrl: 'http://b',

        fetchFn: () => Promise.reject(new Error('offline')),
      }),
    )
    const store = useTreeStore()
    await expect(store.load()).rejects.toBeDefined()
    expect(store.error).toBeDefined()
    expect(store.loading).toBe(false)
  })
})

describe('resolveRelative', () => {
  const root = sampleTree()
  const index = indexTree(root)
  const rezepte = root.subsections[0]!
  const kuchen = rezepte.subsections[0]!
  const id = (href: string, from = kuchen) => resolveRelative(index, from, href)?.id

  it('resolves pages, folders and files relative to the page folder', () => {
    expect(id('Apfelkuchen.md')).toBe('d-apfel')
    expect(id('./Apfelkuchen.md#zutaten')).toBe('d-apfel')
    expect(id('../K%C3%BCrbissuppe.md')).toBe('d-suppe')
    expect(id('../../logo.png')).toBe('r-logo')
    expect(id('/logo.png')).toBe('r-logo')
    expect(id('../../Urlaub')).toBe('s-urlaub')
  })

  it('understands MkDocs directory URLs', () => {
    expect(id('../Kürbissuppe/')).toBe('d-suppe')
    expect(id('Apfelkuchen/')).toBe('d-apfel')
    expect(id('../', rezepte)).toBe('d-index')
  })

  it('ignores absolute and unknown links', () => {
    expect(id('https://example.com/x.md')).toBeUndefined()
    expect(id('mailto:a@b.de')).toBeUndefined()
    expect(id('#anchor')).toBeUndefined()
    expect(id('Nope.md')).toBeUndefined()
    expect(id('../../../../x.png')).toBeUndefined()
  })
})
