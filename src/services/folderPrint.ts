/**
 * The pages of a folder print (`docs/pdf.md` of the backend, section 7): which pages, in which
 * order. Their texts: `stores/folderTexts.ts`.
 */
import type { DocumentModel, SectionModel } from '@/api'
import { indexDocumentOf, sortByName, sortByText } from '@/services/treeIndex'

/**
 * Above these, a print takes long and may fail; only the pages directly in the folder are
 * offered then.
 */
export const FOLDER_PRINT_LIMITS = { pages: 100, images: 300 }

/**
 * The pages of a folder in the order they print: the folder's index page first, then as the tree
 * lists them (subfolders, each the same way, then the pages by their title). Without
 * `recursive`, only the pages directly in the folder.
 */
export function folderDocuments(
  section: SectionModel,
  recursive: boolean,
  title: (document: DocumentModel) => string,
): DocumentModel[] {
  const index = indexDocumentOf(section)
  const others = sortByText(
    section.documents.filter((d) => d !== index),
    title,
  )
  const below = recursive
    ? sortByName(section.subsections).flatMap((sub) => folderDocuments(sub, true, title))
    : []
  return [...(index ? [index] : []), ...below, ...others]
}
