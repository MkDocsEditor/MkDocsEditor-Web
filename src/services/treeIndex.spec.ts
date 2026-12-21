import { describe, expect, it } from 'vitest'

import type { ResourceModel, SectionModel } from '@/api'

import { indexTree, withLocalItems, withPendingResources } from './treeIndex'
import type { LocalTreeItem } from './treeIndex'

const section = (id: string, name: string, rest: Partial<SectionModel> = {}): SectionModel => ({
  type: 'section',
  id,
  name,
  index: '',
  subsections: [],
  documents: [],
  resources: [],
  ...rest,
})

const local = (type: LocalTreeItem['type'], id: string, path: string): LocalTreeItem => ({
  type,
  id,
  path,
  local: { reservationId: id, state: 'rejected' },
})

const tree = () =>
  section('root', '', {
    subsections: [
      section('s-garten', 'Garten', {
        documents: [{ type: 'document', id: 'd-beete', name: 'Beete', filesize: 0, modtime: '' }],
      }),
    ],
  })

/** The ids of the folders above an item, or null when the tree does not show it. */
function shownIn(root: SectionModel | null, id: string): string | null {
  return indexTree(root!).parents.get(id) ?? null
}

describe('withLocalItems', () => {
  it('shows a page next to one of the server with the same name, but never one id twice', () => {
    const shown = withLocalItems(tree(), [
      local('document', 'l-beete', 'Garten/Beete.md'),
      local('document', 'd-beete', 'Woanders/Beete.md'),
    ])!
    expect(shown.subsections[0]!.documents.map((d) => d.id)).toEqual(['d-beete', 'l-beete'])
    expect(shown.documents).toEqual([])
  })

  it('shows an item whose folder is gone in the nearest folder above it', () => {
    const shown = withLocalItems(tree(), [
      local('document', 'l-1', 'Garten/Alt/Tief/Seite.md'),
      local('document', 'l-2', 'Weg/Seite.md'),
    ])
    expect(shownIn(shown, 'l-1')).toBe('s-garten')
    expect(shownIn(shown, 'l-2')).toBe('root')
  })

  it('keeps what is in a folder of this browser in it, also when that shows elsewhere', () => {
    const items = [
      local('document', 'l-page', 'Weg/Neu/Seite.md'),
      local('section', 'l-folder', 'Weg/Neu'),
    ]
    const file = {
      type: 'resource',
      id: 'staged:1',
      name: 'bild.png',
      path: 'Weg/Neu/bild.png',
      filesize: 1,
      modtime: '',
      pending: { reservationId: '1', state: 'staged' },
    } as ResourceModel
    const shown = withPendingResources(withLocalItems(tree(), items), [file])
    expect(shownIn(shown, 'l-folder')).toBe('root')
    expect(shownIn(shown, 'l-page')).toBe('l-folder')
    expect(shownIn(shown, 'staged:1')).toBe('l-folder')
  })

  it('puts the items of a folder into the one the server has at its path, or under its id', () => {
    const shown = withLocalItems(tree(), [
      local('section', 'l-garten', 'Garten'),
      local('document', 'l-1', 'Garten/Neu.md'),
      local('section', 's-garten', 'Frueher'),
      local('document', 'l-2', 'Frueher/Neu.md'),
    ])
    expect(shownIn(shown, 'l-garten')).toBeNull()
    expect(shownIn(shown, 'l-1')).toBe('s-garten')
    expect(shownIn(shown, 'l-2')).toBe('s-garten')
  })
})
