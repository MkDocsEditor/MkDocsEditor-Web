import { defineStore } from 'pinia'
import { ref } from 'vue'

import type { ResourceModel, SectionModel, TreeItem } from '@/api'
import { useNotifyStore } from '@/stores/notify'
import { useUploadsStore } from '@/stores/uploads'
import type { ReplaceOutcome } from '@/stores/uploads'
import type { StagedPage } from '@/sync/pageQueue'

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
  /** A page or folder of this browser that gets another name: the server refused its own. */
  const renamingLocal = ref<StagedPage | null>(null)
  /** The folder the file picker of the app shell chooses files for. */
  const choosingFilesFor = ref<SectionModel | null>(null)
  /** The file the file picker of the app shell chooses a new version for. */
  const choosingReplacementFor = ref<ResourceModel | null>(null)
  /** The folder being printed (`PrintFolderDialog`). */
  const printingFolder = ref<SectionModel | null>(null)

  /**
   * Adds `files` to `section`: they show at once and upload in the background (`uploads`), also
   * offline.
   */
  async function upload(section: SectionModel, files: File[]): Promise<ResourceModel[]> {
    if (files.length === 0) return []
    const notify = useNotifyStore()
    try {
      const created = await useUploadsStore().stage(section.id, files)
      if (created.length > 0)
        notify.success(
          created.length === 1 ? `Added “${created[0]!.name}”` : `Added ${created.length} files`,
        )
      return created
    } catch (error) {
      notify.error(error, 'Adding the files failed', () => void upload(section, files))
      return []
    }
  }

  /**
   * Replaces `resource` with `file`: the new version shows at once and uploads in the background.
   * With `changed`, the server has a newer version than `resource`, and nothing happened.
   */
  async function replace(resource: ResourceModel, file: File): Promise<ReplaceOutcome> {
    try {
      const outcome = await useUploadsStore().replace(resource, file)
      if (outcome === 'staged')
        useNotifyStore().success(`Replacing “${resource.name}” with the new version`)
      return outcome
    } catch (error) {
      useNotifyStore().error(error, 'Replacing the file failed')
      return 'failed'
    }
  }

  return {
    deleting,
    remove: (item: TreeItem) => void (deleting.value = item),
    creating,
    newPage: (parent: SectionModel) => void (creating.value = { kind: 'document', parent }),
    newFolder: (parent: SectionModel) => void (creating.value = { kind: 'section', parent }),
    renamingLocal,
    renameLocal: (record: StagedPage) => void (renamingLocal.value = record),
    choosingFilesFor,
    chooseFiles: (section: SectionModel) => void (choosingFilesFor.value = section),
    upload,
    choosingReplacementFor,
    chooseReplacement: (resource: ResourceModel) => void (choosingReplacementFor.value = resource),
    replace,
    printingFolder,
    printFolder: (section: SectionModel) => void (printingFolder.value = section),
  }
})
