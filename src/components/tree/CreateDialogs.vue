<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { ref, watch } from 'vue'
import { useRouter } from 'vue-router'

import type { ResourceModel } from '@/api'

import NameDialog from '@/components/common/NameDialog.vue'
import { openWhileSet } from '@/services/dialogTarget'
import { stripMarkdownExtension } from '@/services/names'
import { markCreated } from '@/services/newDocument'
import { useItemActionsStore } from '@/stores/itemActions'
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

const { creating } = storeToRefs(actions)
const open = openWhileSet(creating)
/** Kept while the dialog closes, so its title does not change on the way out. */
const kind = ref<Creating['kind']>('document')
watch(creating, (value) => {
  if (value) kind.value = value.kind
})

async function create(name: string): Promise<void> {
  const target = actions.creating
  if (!target) return
  if (target.kind === 'section') {
    await tree.createSection(target.parent.id, name)
    notify.success(`Created folder “${name}”`)
  } else {
    const doc = await tree.createDocument(target.parent.id, stripMarkdownExtension(name))
    markCreated(doc.id)
    await router.push({ name: 'document', params: { id: doc.id } })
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
