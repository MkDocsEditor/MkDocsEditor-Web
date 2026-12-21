<script setup lang="ts">
import {
  mdiAccountGroupOutline,
  mdiCloseCircleOutline,
  mdiRefresh,
  mdiDelete,
  mdiDownload,
  mdiFileDocumentPlusOutline,
  mdiFolderPlusOutline,
  mdiAccountMultipleCheckOutline,
  mdiFolderMoveOutline,
  mdiFileReplaceOutline,
  mdiPencil,
  mdiPin,
  mdiPinOff,
  mdiPrinterOutline,
  mdiUpload,
} from '@mdi/js'

import { computed } from 'vue'

import type { TreeItem } from '@/api'
import { downloadResource } from '@/composables/downloadResource'
import { useAuthStore } from '@/stores/auth'
import { useFeedAudiencesStore } from '@/stores/feedAudiences'
import { useItemActionsStore } from '@/stores/itemActions'
import { useMoveStore } from '@/stores/move'
import { usePinsStore } from '@/stores/pins'
import { useUploadsStore } from '@/stores/uploads'

/**
 * New page, folder and upload (folders only), print (folders only), pin (pages only), download
 * (files only), rename, move and delete of an item, as entries of a menu. A file the server does
 * not have yet offers saving it, trying again after a failure and cancelling its upload instead.
 */
defineProps<{ item: TreeItem }>()

const move = useMoveStore()
const actions = useItemActionsStore()
const pins = usePinsStore()
pins.ensureLoaded()
const audiences = useFeedAudiencesStore()
audiences.ensureLoaded()
// readers cannot add anything; the server refuses it too
const auth = useAuthStore()
const uploads = useUploadsStore()
/** Moves, renames and deletes of pages and folders need the server (`docs/offline-resources.md` section 15). */
const offline = computed(() => uploads.serverUnreachable())
const NEEDS_SERVER = 'Needs a connection to the server'
</script>

<template>
  <template v-if="item.type === 'section' && auth.role !== 'reader'">
    <v-list-item
      :prepend-icon="mdiFileDocumentPlusOutline"
      title="New page…"
      data-testid="item-new-document"
      @click="actions.newPage(item)"
    />
    <v-list-item
      :prepend-icon="mdiFolderPlusOutline"
      title="New folder…"
      data-testid="item-new-section"
      @click="actions.newFolder(item)"
    />
    <v-list-item
      :prepend-icon="mdiUpload"
      title="Upload files…"
      data-testid="item-upload"
      @click="actions.chooseFiles(item)"
    />
    <v-divider />
  </template>
  <template v-if="item.type === 'section'">
    <v-list-item
      :prepend-icon="mdiPrinterOutline"
      title="Print folder / save as PDF…"
      data-testid="item-print-folder"
      @click="actions.printFolder(item)"
    />
    <v-divider />
  </template>
  <template v-if="item.type === 'document' && pins.available">
    <v-list-item
      :prepend-icon="pins.isPinned('personal', item.id) ? mdiPinOff : mdiPin"
      :title="pins.isPinned('personal', item.id) ? 'Unpin for me' : 'Pin for me'"
      data-testid="item-pin-personal"
      @click="pins.setPinned('personal', item.id, !pins.isPinned('personal', item.id))"
    />
    <v-list-item
      v-if="pins.canPinForEveryone"
      :prepend-icon="pins.isPinned('family', item.id) ? mdiPinOff : mdiAccountGroupOutline"
      :title="pins.isPinned('family', item.id) ? 'Unpin for everyone' : 'Pin for everyone'"
      data-testid="item-pin-family"
      @click="pins.setPinned('family', item.id, !pins.isPinned('family', item.id))"
    />
    <v-divider />
  </template>
  <template v-if="item.type === 'resource' && item.pending && !item.pending.uploader">
    <v-list-item
      :prepend-icon="mdiDownload"
      title="Save file elsewhere"
      data-testid="item-download"
      @click="downloadResource(item)"
    />
    <v-list-item
      v-if="item.pending.state === 'rejected'"
      :prepend-icon="mdiRefresh"
      title="Try again"
      data-testid="item-upload-retry"
      @click="uploads.retry(item.pending.reservationId)"
    />
    <v-list-item
      :prepend-icon="mdiCloseCircleOutline"
      title="Cancel upload…"
      base-color="error"
      data-testid="item-upload-cancel"
      @click="uploads.askCancel(item)"
    />
  </template>
  <template v-if="item.type === 'resource' && !item.pending">
    <v-list-item
      :prepend-icon="mdiDownload"
      title="Download"
      data-testid="item-download"
      @click="downloadResource(item)"
    />
    <v-list-item
      v-if="auth.role !== 'reader'"
      :prepend-icon="mdiFileReplaceOutline"
      title="Replace with a new version…"
      data-testid="item-replace"
      @click="actions.chooseReplacement(item)"
    />
    <v-divider />
  </template>
  <template
    v-if="(item.type === 'section' || item.type === 'document') && audiences.canChangeItem(item)"
  >
    <v-list-item
      :prepend-icon="mdiAccountMultipleCheckOutline"
      title="Activity shown to…"
      data-testid="item-feed-audience"
      @click="audiences.open(item)"
    />
    <v-divider />
  </template>
  <template v-if="item.type !== 'resource' || !item.pending">
    <v-list-item
      :prepend-icon="mdiPencil"
      title="Rename…"
      :disabled="offline"
      :subtitle="offline ? NEEDS_SERVER : undefined"
      data-testid="item-rename"
      @click="move.rename(item)"
    />
    <v-list-item
      :prepend-icon="mdiFolderMoveOutline"
      title="Move to…"
      :disabled="offline"
      :subtitle="offline ? NEEDS_SERVER : undefined"
      data-testid="item-move"
      @click="move.open(item)"
    />
    <v-list-item
      :prepend-icon="mdiDelete"
      title="Delete…"
      base-color="error"
      :disabled="offline && item.type !== 'resource'"
      :subtitle="offline && item.type !== 'resource' ? NEEDS_SERVER : undefined"
      data-testid="item-delete"
      @click="actions.remove(item)"
    />
  </template>
</template>
