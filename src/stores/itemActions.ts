import { defineStore } from 'pinia'
import { ref } from 'vue'

import type { ResourceModel, SectionModel, TreeItem } from '@/api'
import { useNotifyStore } from '@/stores/notify'
import { useTreeStore } from '@/stores/tree'

/** A page or folder being named for a folder. */
export interface Creating {
  kind: 'document' | 'section'
  parent: SectionModel
}

/**
 * Deleting a folder, page or file, creating pages, folders and files in a folder, and printing a
 * folder, from wherever it is offered: the tree, folder lists and the pages of the items. The
 * dialogs live once in the app shell. Rename and move go through the move dialog (`move`), which updates the links.
 */
export const useItemActionsStore = defineStore('itemActions', () => {
  const deleting = ref<TreeItem | null>(null)
  const creating = ref<Creating | null>(null)
  /** The folder the file picker of the app shell chooses files for. */
  const choosingFilesFor = ref<SectionModel | null>(null)
  /** The folder being printed (`PrintFolderDialog`). */
  const printingFolder = ref<SectionModel | null>(null)

  /** Uploads `files` into `section` and says how it went. */
  async function upload(section: SectionModel, files: File[]): Promise<ResourceModel[]> {
    if (files.length === 0) return []
    const notify = useNotifyStore()
    try {
      const created = await useTreeStore().uploadFiles(section.id, files)
      notify.success(
        created.length === 1
          ? `Uploaded “${created[0]!.name}”`
          : `Uploaded ${created.length} files`,
      )
      return created
    } catch (error) {
      notify.error(error, 'Upload failed', () => void upload(section, files))
      return []
    }
  }

  return {
    deleting,
    remove: (item: TreeItem) => void (deleting.value = item),
    creating,
    newPage: (parent: SectionModel) => void (creating.value = { kind: 'document', parent }),
    newFolder: (parent: SectionModel) => void (creating.value = { kind: 'section', parent }),
    choosingFilesFor,
    chooseFiles: (section: SectionModel) => void (choosingFilesFor.value = section),
    upload,
    printingFolder,
    printFolder: (section: SectionModel) => void (printingFolder.value = section),
  }
})
