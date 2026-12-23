<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { nextTick, ref, watch } from 'vue'
import { loadRouteLocation, useRouter } from 'vue-router'

import { ApiError } from '@/api'
import type { ResourceModel, SectionModel } from '@/api'

import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import NameDialog from '@/components/common/NameDialog.vue'
import { MessageError } from '@/services/messageError'
import { openWhileSet } from '@/services/dialogTarget'
import { stripMarkdownExtension } from '@/services/names'
import { markCreated } from '@/services/newDocument'
import { resourceVersion } from '@/services/resourceUrls'
import { useItemActionsStore } from '@/stores/itemActions'
import { nameOf, useLocalPagesStore } from '@/stores/localPages'
import type { Creating } from '@/stores/itemActions'
import { useNotifyStore } from '@/stores/notify'
import { useTreeStore } from '@/stores/tree'
import { useUploadsStore } from '@/stores/uploads'
import { loadAutomerge } from '@/sync/automerge'
import type { StagedPage } from '@/sync/pageQueue'

/**
 * The name dialogs for a new page or folder and for one the server refused, and the file pickers of
 * `useItemActionsStore`, once for the whole app.
 */
const actions = useItemActionsStore()
const tree = useTreeStore()
const uploads = useUploadsStore()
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

/** `name` as the name of an item in `parent`; the dialog says when it is taken there. */
function freeName(kind: Creating['kind'], name: string, parent: SectionModel): string {
  const fileName = kind === 'section' ? name : stripMarkdownExtension(name)
  const siblings = kind === 'section' ? parent.subsections : parent.documents
  if (siblings.some((s) => s.name === fileName))
    throw new ApiError('This name already exists.', 409)
  return fileName
}

/**
 * A new page needs the editor. The app loads it in the background (`App.vue`), but not in a
 * browser that saves data, and not when the connection broke before: the dialog says so then,
 * instead of creating a page that cannot be shown.
 */
async function loadEditor(): Promise<void> {
  try {
    await Promise.all([
      loadAutomerge(),
      loadRouteLocation(router.resolve({ name: 'document', params: { id: 'new' } })),
    ])
  } catch (error) {
    if (!uploads.serverUnreachable()) throw error
    console.warn('mkdocseditor: could not load the editor for a new page', error)
    throw new MessageError(
      'This browser has not loaded the editor yet, and that needs a connection to the server. Create the page once you are online again.',
    )
  }
}

/**
 * Pages and folders are created in this browser first, online too, and show at once; the server
 * gets them right after (`docs/offline-resources.md` section 7).
 */
async function create(name: string): Promise<void> {
  const target = actions.creating
  if (!target) return
  const parent = tree.section(target.parent.id) ?? target.parent
  const fileName = freeName(target.kind, name, parent)
  const parentPath = tree.path(parent.id)
  if (target.kind === 'section') {
    await localPages.createFolder(parentPath, fileName)
    notify.success(`Created folder “${fileName}”`)
  } else {
    await loadEditor()
    const id = await localPages.createPage(parentPath, fileName)
    markCreated(id)
    await router.push({ name: 'document', params: { id } })
  }
}

const { renamingLocal } = storeToRefs(actions)
const renameOpen = openWhileSet(renamingLocal)
/** Kept while the dialog closes, like `kind`. */
const renamed = ref<StagedPage | null>(null)
watch(renamingLocal, (record) => {
  if (record) renamed.value = record
})

/** Another name for a page or folder the server refused for its name. */
async function rename(name: string): Promise<void> {
  const record = renamed.value
  if (!record) return
  const folder = record.path.split('/').slice(0, -1).join('/')
  const parent = folder ? tree.byPath(folder) : tree.root
  const fileName =
    parent?.type === 'section'
      ? freeName(record.type, name, parent)
      : record.type === 'section'
        ? name
        : stripMarkdownExtension(name)
  await localPages.rename(record.reservationId, fileName)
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
/** The version of the file when the picker opened: only that one is replaced without a question. */
let replacementVersion = ''
watch(
  () => actions.choosingReplacementFor,
  (resource) => {
    if (!resource) return
    replacementTarget = resource
    replacementVersion = resourceVersion(currentFile(resource))
    actions.choosingReplacementFor = null
    replacementInput.value?.click()
  },
  { flush: 'sync' },
)

function onReplacementChosen(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file && replacementTarget)
    void replaceUnlessChanged(replacementTarget, file, replacementVersion)
}

/** The file as the tree knows it now. */
function currentFile(resource: ResourceModel): ResourceModel {
  const item = tree.get(resource.id)
  return item?.type === 'resource' ? item : resource
}

/** A new version of the file that arrived while the picker was open, and the file chosen. */
const changedFile = ref<{ resource: ResourceModel; file: File; version: string } | null>(null)
const changedOpen = ref(false)

/**
 * Replaces `resource` with `file` if it is still at `version`, the one the user knew. A newer one
 * would be replaced without anyone having seen it, so that asks first.
 */
async function replaceUnlessChanged(
  resource: ResourceModel,
  file: File,
  version: string,
): Promise<void> {
  const now = currentFile(resource)
  // the tree may not know the newer version yet: the replace finds it then
  if (resourceVersion(now) === version && (await actions.replace(now, file)) !== 'changed') return
  const latest = currentFile(resource)
  changedFile.value = { resource: latest, file, version: resourceVersion(latest) }
  changedOpen.value = true
}

function onReplaceChanged(): void {
  const changed = changedFile.value
  // it may have changed again while the question was open: that asks again, once this dialog closed
  if (changed)
    void nextTick(() => replaceUnlessChanged(changed.resource, changed.file, changed.version))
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
  <NameDialog
    v-model="renameOpen"
    :title="renamed?.type === 'section' ? 'Rename folder' : 'Rename page'"
    label="Name"
    :initial="renamed ? nameOf(renamed) : ''"
    confirm-text="Rename"
    hint="Links to it in other pages keep the old name."
    :save="rename"
  />
  <input
    ref="fileInput"
    type="file"
    multiple
    hidden
    aria-label="Upload files"
    data-testid="tree-file-input"
    @change="onFilesChosen"
  />
  <input
    ref="replacementInput"
    type="file"
    hidden
    aria-label="Choose the new version"
    data-testid="replace-file-input"
    @change="onReplacementChosen"
  />
  <ConfirmDialog
    v-model="changedOpen"
    :title="`“${changedFile?.resource.name}” has changed`"
    text="A new version of this file arrived while you chose yours. Replace the new version?"
    confirm-text="Replace"
    danger
    @confirm="onReplaceChanged"
  />
</template>
