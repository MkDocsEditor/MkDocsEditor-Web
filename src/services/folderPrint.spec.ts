import { describe, expect, it } from 'vitest'

import type { DocumentModel, SectionModel } from '@/api'

import { folderDocuments } from './folderPrint'

const doc = (id: string, name = id): DocumentModel => ({
  type: 'document',
  id,
  name,
  filesize: 1,
  modtime: '',
  url: '',
})

const section = (
  id: string,
  documents: DocumentModel[],
  subsections: SectionModel[] = [],
): SectionModel => ({ type: 'section', id, name: id, documents, subsections, resources: [] })

describe('folderDocuments', () => {
  const tree = section(
    'Kitchen',
    [doc('zebra', 'a-zebra'), doc('k-index', 'index'), doc('apple')],
    [
      section('Tools', [doc('saw'), doc('t-readme', 'README')]),
      section('Bowls', [doc('bowl')], [section('Small', [doc('cup')])]),
    ],
  )
  // the title of a page as the tree shows it, which can differ from its file name
  const title = (d: DocumentModel) => (d.id === 'zebra' ? 'Zebra' : d.name)

  it('starts with the index page, then the subfolders, then the pages by title', () => {
    expect(folderDocuments(tree, true, title).map((d) => d.id)).toEqual([
      'k-index',
      // a folder without an index page: its subfolders first, as the tree lists them
      'cup',
      'bowl',
      't-readme',
      'saw',
      'apple',
      'zebra',
    ])
  })

  it('has only the pages directly in the folder without its subfolders', () => {
    expect(folderDocuments(tree, false, title).map((d) => d.id)).toEqual([
      'k-index',
      'apple',
      'zebra',
    ])
  })
})
