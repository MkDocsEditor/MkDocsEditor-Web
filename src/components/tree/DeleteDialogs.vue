<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { ApiError } from '@/api'
import type { TreeItem } from '@/api'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import { useBreakWarning, useExternalBacklinks } from '@/components/references/backlinks'
import { findReferences } from '@/markdown/references'
import { cachedResourceObjectUrl, holdVersions } from '@/services/resourceUrls'
import { useDeletesStore } from '@/stores/deletes'
import { ITEM_LABELS } from '@/services/names'
import { useItemActionsStore } from '@/stores/itemActions'
import { useLocalPagesStore } from '@/stores/localPages'
import { useNotifyStore } from '@/stores/notify'
import { usePagesStore } from '@/stores/pages'
import { useQrStore } from '@/stores/qr'
import { useTransfersStore } from '@/stores/transfers'
import { useTreeStore } from '@/stores/tree'
import { useUploadsStore } from '@/stores/uploads'
import { sha256Hex } from '@/sync/uploads'

/** The delete confirmation of `useItemActionsStore`, once for the whole app. */
const actions = useItemActionsStore()
const tree = useTreeStore()
const transfers = useTransfersStore()
const notify = useNotifyStore()
const route = useRoute()
const router = useRouter()

/** Kept while the dialog closes, so its text does not change on the way out. */
const shown = ref<TreeItem | null>(null)
watch(
  () => actions.deleting,
  (item) => {
    if (item) shown.value = item
  },
)
// deleting offline names the version the user saw: it stays, also when a newer one loads
watch(
  () => actions.deleting,
  (item, _, onCleanup) => {
    if (item?.type === 'resource') onCleanup(holdVersions(item))
  },
)
const deleteOpen = computed({
  get: () => actions.deleting !== null,
  set: (open: boolean) => {
    if (!open) actions.deleting = null
  },
})
// Deleting a page somebody has open fails with 409; the user can then force it.
const forcing = ref<TreeItem | null>(null)
const forceOpen = computed({
  get: () => forcing.value !== null,
  set: (open: boolean) => {
    if (!open) forcing.value = null
  },
})

/** Whether the open page is `item`, or lies inside it. */
function shows(item: TreeItem): boolean {
  const id = route.params.id
  if (!['section', 'document', 'resource'].includes(String(route.name))) return false
  if (typeof id !== 'string') return false
  return id === item.id || tree.ancestors(id).some((a) => a.id === item.id)
}

function isInUse(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409
}

/** A big folder takes the server a while: the transfers indicator shows it is still at work. */
function deleteItem(item: TreeItem, force: boolean): Promise<void> {
  return transfers.track(`Deleting “${item.name}”`, async () => {
    if (item.type === 'section') await tree.deleteSection(item.id, force)
    else if (item.type === 'document') await tree.deleteDocument(item.id, force)
    else await tree.deleteResource(item.id)
  })
}

/** How long the server may take to notice that our own editor closed. */
const CLOSE_GRACE_MS = 500

/**
 * Without the server, a file is deleted here at once and on the server once it can be reached,
 * only while it still has the version the user saw (`docs/offline-resources.md` section 14):
 * that needs its bytes, as this tab loaded them.
 */
async function removeOffline(item: TreeItem, pages: string[] | null): Promise<void> {
  if (item.type !== 'resource') {
    notify.error(
      new Error('Deleting pages and folders needs a connection to the server.'),
      'Delete failed',
    )
    return
  }
  const uploads = useUploadsStore()
  // a new version not on the server yet goes with it: the server still has the one before
  const staged = uploads.stagedReplace(item.id)
  const loaded = cachedResourceObjectUrl(item)
  let sha256: string
  try {
    if (staged?.base) sha256 = staged.base.sha256
    else if (!loaded) throw new Error('not loaded')
    else sha256 = await sha256Hex(await (await fetch(await loaded)).blob())
  } catch (error) {
    console.warn('mkdocseditor: no loaded version of a file to delete offline', error)
    notify.error(
      new Error(
        `“${item.name}” was not opened in this tab, so it cannot be deleted while the server cannot be reached.`,
      ),
      'Delete failed',
    )
    return
  }
  if (shows(item)) await leave(item)
  await useDeletesStore().queue({
    resourceId: item.id,
    path: item.path ?? tree.path(item.id),
    sha256,
    size: item.filesize,
    modtime: item.modtime,
    backlinks: pages,
  })
  // only once the delete is stored: until then the new version is all there is of it
  if (staged) await uploads.cancel(staged.reservationId)
  notify.success(`Deleted “${item.name}”: the server hears of it once it can be reached`)
}

/**
 * The pages whose text in this browser links to `item`, or null without any page texts here:
 * offline, the server cannot say.
 */
function cachedLinkingPages(item: TreeItem): string[] | null {
  const pages = usePagesStore().pages
  if (pages.size === 0) return null
  const linking: string[] = []
  for (const [id, page] of pages) {
    const folder = tree.parentOf(id)
    if (!folder) continue
    const links = findReferences(page.text)
    if (links.some((link) => tree.resolve(folder.id, link.destination)?.id === item.id))
      linking.push(id)
  }
  return linking
}

/** Goes to the folder of `item`, or the files, before it goes. */
async function leave(item: TreeItem): Promise<void> {
  const parent = tree.parentOf(item.id)?.id
  await router.replace(
    parent && parent !== tree.root?.id
      ? { name: 'section', params: { id: parent } }
      : { name: 'files' },
  )
}

/** Whether `item` is a page or folder of this browser that the server does not have yet. */
function isLocal(item: TreeItem | null): boolean {
  return (item?.type === 'document' || item?.type === 'section') && item.local !== undefined
}

/**
 * Discards a page or folder of this browser that the server does not have yet
 * (`docs/offline-resources.md` section 7). A folder with such pages in it keeps them, so it stays.
 */
async function discard(item: TreeItem): Promise<void> {
  if (item.type === 'resource' || !item.local) return
  if (item.type === 'section' && hasLocalItems(item)) {
    notify.error(
      new Error('Discard the new pages, folders and files in it first.'),
      'Discard failed',
    )
    return
  }
  if (shows(item)) await leave(item)
  try {
    const outcome = await useLocalPagesStore().discard(item.local.reservationId)
    if (outcome.kind === 'discarded') notify.success(`Discarded “${item.name}”`)
  } catch (error) {
    console.warn('mkdocseditor: could not discard a new page', error)
    notify.error(
      new Error(
        'The server may have it already, and cannot be asked now. Try again once it can be reached.',
      ),
      'Discard failed',
    )
  }
}

function hasLocalItems(section: TreeItem): boolean {
  if (section.type !== 'section') return false
  return (
    section.documents.some((d) => d.local) ||
    section.resources.some((r) => r.pending) ||
    section.subsections.some((s) => s.local || hasLocalItems(s))
  )
}

async function remove(item: TreeItem | null, force = false): Promise<void> {
  if (!item) return
  if (isLocal(item)) {
    await discard(item)
    return
  }
  if (!force && useUploadsStore().serverUnreachable()) {
    // the links the dialog showed, else those of the pages in this browser: on reconnect, every
    // other page that links to it raises a notice before it goes
    const pages = backlinks.value
      ? [...new Set(backlinks.value.map((l) => l.source.id))]
      : cachedLinkingPages(item)
    await removeOffline(item, pages)
    return
  }
  // a new version not on the server yet is given up with the file, once the file is gone
  const staged = item.type === 'resource' ? useUploadsStore().stagedReplace(item.id) : undefined
  // Leave first: the own editor of the page would count as someone who has it open. Read the
  // parent before, afterwards the tree no longer has the item.
  if (shows(item)) await leave(item)
  try {
    try {
      await deleteItem(item, force)
    } catch (error) {
      if (force || !isInUse(error)) throw error
      // the close of the own connection may not have arrived yet
      await new Promise((resolve) => setTimeout(resolve, CLOSE_GRACE_MS))
      await deleteItem(item, force)
    }
    if (staged) await useUploadsStore().cancel(staged.reservationId)
    notify.success(`Deleted “${item.name}”`)
  } catch (error) {
    if (!force && isInUse(error)) forcing.value = item
    else notify.error(error, 'Delete failed', () => void remove(item, force))
  }
}

const target = shown
// pages and folders of this browser: the server knows nothing of them, nor of links to them
const backlinks = useExternalBacklinks(() => (isLocal(actions.deleting) ? null : actions.deleting))
const deleteWarning = useBreakWarning(() => actions.deleting, backlinks)
const qr = useQrStore()

/** Stickers stop working: say which, and that the codes can go on another page. */
const qrWarning = computed(() => {
  const keys = target.value ? qr.keysIn(target.value) : []
  if (keys.length === 0) return ''
  const names = keys.map((k) => `“${k}”`).join(', ')
  return keys.length === 1
    ? `Stickers with the QR code ${names} then open no page, until you put the code on another one.`
    : `Stickers with the QR codes ${names} then open no page, until you put the codes on other ones.`
})
/**
 * Offline the server cannot say which pages link to a file: the pages in this browser can, the
 * others are checked once it can be reached.
 */
function offlineLinks(item: TreeItem): string {
  if (item.type !== 'resource' || backlinks.value || !useUploadsStore().serverUnreachable())
    return ''
  const known = cachedLinkingPages(item)
  const here =
    known && known.length > 0
      ? `${known.length === 1 ? '1 page' : `${known.length} pages`} in this browser link to it; those links will break. `
      : ''
  return `${here}Links could not be checked with the server: they are checked once it can be reached, and you are asked again if ${here ? 'other pages' : 'pages'} link to it.`
}
const title = computed(() => {
  if (!target.value) return ''
  const label = ITEM_LABELS[target.value.type]
  return isLocal(target.value) ? `Discard ${label}?` : `Delete ${label}?`
})
const text = computed(() => {
  const item = target.value
  if (!item) return ''
  if (isLocal(item))
    return item.type === 'section'
      ? `The folder “${item.name}” is not on the server yet. It is discarded.`
      : `“${item.name}” is not on the server yet. It is discarded with its text in this browser.`
  const base =
    item.type === 'section'
      ? `The folder “${item.name}” is deleted with everything in it, for everyone.`
      : `“${item.name}” will be deleted for everyone.`
  return [base, deleteWarning.value, offlineLinks(item), qrWarning.value].filter(Boolean).join(' ')
})

function confirm(): void {
  void remove(target.value)
}
</script>

<template>
  <ConfirmDialog
    v-model="deleteOpen"
    :title="title"
    :text="text"
    :confirm-text="isLocal(target) ? 'Discard' : 'Delete'"
    danger
    @confirm="confirm"
  />
  <ConfirmDialog
    v-model="forceOpen"
    title="Being edited right now"
    text="Someone has this open right now. If you delete it anyway, they get a notice and can still copy their text."
    confirm-text="Delete anyway"
    danger
    @confirm="remove(forcing, true)"
  />
</template>
