<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { ref, watch } from 'vue'
import { useRouter } from 'vue-router'

import { ApiError } from '@/api'
import type { ResourceModel } from '@/api'

import NameDialog from '@/components/common/NameDialog.vue'
import { openWhileSet } from '@/services/dialogTarget'
import { stripMarkdownExtension } from '@/services/names'
import { markCreated } from '@/services/newDocument'
import { useItemActionsStore } from '@/stores/itemActions'
import { useLocalPagesStore } from '@/stores/localPages'
import type { Creating } from '@/stores/itemActions'
import { useNotifyStore } from '@/stores/notify'
import { useTreeStore } from '@/stores/tree'

/**
 * The name dialog for a new page or folder and the file picker for uploads of
 * `useItemActionsStore`, once for the whole app.
 */
const actions = useItemActionsStore()
const tree = useTreeStore()
const notify = useNotifyStore()
const router = useRouter()
const localPages = useLocalPagesStore()

const { creating } = storeToRefs(actions)
const open = openWhileSet(creating)
/** Kept while the dialog closes, so its title does not change on the way out. */
const kind = ref<Creating['kind']>('document')
watch(creating, (value) => {
  if (value) kind.value = value.kind
})

/**
 * Pages and folders are created in this browser first, online too, and show at once; the server
 * gets them right after (`docs/offline-resources.md` section 7).
 */
async function create(name: string): Promise<void> {
  const target = actions.creating
  if (!target) return
  const parent = tree.section(target.parent.id) ?? target.parent
  const fileName = target.kind === 'section' ? name : stripMarkdownExtension(name)
  const taken =
    target.kind === 'section'
      ? parent.subsections.some((s) => s.name.toLowerCase() === fileName.toLowerCase())
      : parent.documents.some((d) => d.name.toLowerCase() === fileName.toLowerCase())
  // the dialog says so, as for a name the server refuses
  if (taken) throw new ApiError('This name already exists.', 409)
  const parentPath = tree.path(parent.id)
  if (target.kind === 'section') {
    await localPages.createFolder(parentPath, fileName)
    notify.success(`Created folder “${fileName}”`)
  } else {
    const id = await localPages.createPage(parentPath, fileName)
    markCreated(id)
    await router.push({ name: 'document', params: { id } })
  }
}

// The picker opens in the click on the menu entry: browsers only allow it during a click.
const fileInput = ref<HTMLInputElement | null>(null)
let uploadTarget: Creating['parent'] | null = null
watch(
  () => actions.choosingFilesFor,
  (section) => {
    if (!section) return
    uploadTarget = section
    actions.choosingFilesFor = null
    fileInput.value?.click()
  },
  { flush: 'sync' },
)

// a new version of a file, chosen like files to upload
const replacementInput = ref<HTMLInputElement | null>(null)
let replacementTarget: ResourceModel | null = null
watch(
  () => actions.choosingReplacementFor,
  (resource) => {
    if (!resource) return
    replacementTarget = resource
    actions.choosingReplacementFor = null
    replacementInput.value?.click()
  },
  { flush: 'sync' },
)

function onReplacementChosen(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file && replacementTarget) void actions.replace(replacementTarget, file)
}

function onFilesChosen(event: Event): void {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (uploadTarget) void actions.upload(uploadTarget, files)
}
</script>

<template>
  <NameDialog
    v-model="open"
    :title="kind === 'section' ? 'New folder' : 'New page'"
    label="Name"
    confirm-text="Create"
    :save="create"
  />
  <input
    ref="fileInput"
    type="file"
    multiple
    hidden
    data-testid="tree-file-input"
    @change="onFilesChosen"
  />
  <input
    ref="replacementInput"
    type="file"
    hidden
    data-testid="replace-file-input"
    @change="onReplacementChosen"
  />
</template>
