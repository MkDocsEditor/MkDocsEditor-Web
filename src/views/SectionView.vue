<script setup lang="ts">
import {
  mdiOpenInNew,
  mdiFileDocumentPlusOutline,
  mdiFolderPlusOutline,
  mdiPlus,
  mdiUpload,
} from '@mdi/js'
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'

import type { TreeItem } from '@/api'
import PageHeader from '@/components/common/PageHeader.vue'
import OnlineAvatars from '@/components/common/OnlineAvatars.vue'
import ItemActionsMenu from '@/components/tree/ItemActionsMenu.vue'
import ShowInTreeItem from '@/components/tree/ShowInTreeItem.vue'
import FeedAudienceIndicator from '@/components/tree/FeedAudienceIndicator.vue'
import ItemBreadcrumbs from '@/components/tree/ItemBreadcrumbs.vue'
import SyncStatus from '@/components/tree/SyncStatus.vue'
import PendingIcon from '@/components/resources/PendingIcon.vue'
import LocalItemIcon from '@/components/tree/LocalItemIcon.vue'
import ResourceThumb from '@/components/resources/ResourceThumb.vue'
import { colorFor, formatSize } from '@/services/icons'
import { statusIcon, statusLabel } from '@/services/materialIcons'
import { listNames, plural } from '@/services/names'
import { localLabel } from '@/services/localItems'
import { openFile } from '@/composables/useOpenFile'
import { useFeedAudiencesStore } from '@/stores/feedAudiences'
import { useItemActionsStore } from '@/stores/itemActions'
import { useLiveStore } from '@/stores/live'
import { useLocalPagesStore } from '@/stores/localPages'
import { useMovedRedirect } from '@/composables/useMovedRedirect'
import { useNotifyStore } from '@/stores/notify'
import { usePageMetaStore } from '@/stores/pageMeta'
import { useTreeStore } from '@/stores/tree'
import { useUploadsStore } from '@/stores/uploads'
import { sortByName, sortByText } from '@/services/treeIndex'

const props = defineProps<{ id?: string }>()

const tree = useTreeStore()
const live = useLiveStore()
const notify = useNotifyStore()
const pageMeta = usePageMetaStore()
const actions = useItemActionsStore()
const audiences = useFeedAudiencesStore()
const uploads = useUploadsStore()
audiences.ensureLoaded()

const section = computed(() =>
  props.id === undefined ? tree.root : (tree.section(props.id) ?? null),
)
const lookingUp = useMovedRedirect(
  () => props.id ?? '',
  'section',
  () => props.id !== undefined && !!tree.root && !tree.loading && section.value === null,
)
// a folder of this browser that joined a folder the server had at its path (that one is it now),
// or got a new id before the server had it
const localPages = useLocalPagesStore()
const router = useRouter()
watch(
  () => (props.id ? localPages.currentId(props.id) : undefined),
  (id) => {
    if (id !== undefined && id !== props.id)
      void router.replace({ name: 'section', params: { id } })
  },
  { immediate: true },
)
const isRoot = computed(() => section.value !== null && section.value.id === tree.root?.id)
const ancestors = computed(() => (section.value ? tree.ancestors(section.value.id) : []))
const title = computed(() => (isRoot.value ? 'Wiki' : (section.value?.name ?? '')))

const entries = computed<TreeItem[]>(() =>
  section.value
    ? [
        ...sortByName(section.value.subsections),
        ...sortByText(section.value.documents, pageMeta.title),
        ...sortByName(section.value.resources),
      ]
    : [],
)

/** "2 files are not on the server yet", or ''. */
const pendingText = computed(() => {
  const files = section.value?.resources.filter((r) => r.pending).length ?? 0
  const pages = section.value?.documents.filter((d) => d.local).length ?? 0
  const folders = section.value?.subsections.filter((s) => s.local).length ?? 0
  const parts = [
    files > 0 ? plural(files, 'file') : '',
    pages > 0 ? plural(pages, 'page') : '',
    folders > 0 ? plural(folders, 'folder') : '',
  ].filter(Boolean)
  if (parts.length === 0) return ''
  const one = files + pages + folders === 1
  return `${listNames(parts, (part) => part)} ${one ? 'is' : 'are'} not on the server yet.`
})

function subtitle(item: TreeItem): string {
  if (item.type !== 'resource' && item.local) return localLabel(item.local)
  if (item.type === 'section') {
    const count = item.subsections.length + item.documents.length + item.resources.length
    return plural(count, 'item')
  }
  if (item.type === 'resource')
    return item.pending ? uploads.label(item) : formatSize(item.filesize)
  return pageMeta.meta(item.id).description ?? ''
}

/** The routes are named like the item types. */
function linkTo(item: TreeItem) {
  return { name: item.type, params: { id: item.id } }
}

async function open(item: TreeItem): Promise<void> {
  try {
    await openFile(item.id)
  } catch (error) {
    notify.error(error, 'Could not open the file', () => void open(item))
  }
}

// uploads: from the menu or by dropping files onto the list
const fileInput = ref<HTMLInputElement | null>(null)
const uploading = ref(false)
const dragging = ref(false)
let dragDepth = 0

async function upload(files: File[]): Promise<void> {
  const target = section.value
  if (!target || files.length === 0) return
  uploading.value = true
  try {
    await actions.upload(target, files)
  } finally {
    uploading.value = false
  }
}

function onFilesChosen(event: Event): void {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  void upload(files)
}

function hasFiles(event: DragEvent): boolean {
  return event.dataTransfer?.types.includes('Files') ?? false
}

function onDragEnter(event: DragEvent): void {
  if (!hasFiles(event)) return
  dragDepth++
  dragging.value = true
}

function onDragLeave(event: DragEvent): void {
  if (!hasFiles(event)) return
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) dragging.value = false
}

function onDrop(event: DragEvent): void {
  dragDepth = 0
  dragging.value = false
  void upload(Array.from(event.dataTransfer?.files ?? []))
}
</script>

<template>
  <v-container
    class="section-view pb-16"
    :class="{ 'section-view--dragging': dragging }"
    @dragenter="onDragEnter"
    @dragleave="onDragLeave"
    @dragover.prevent
    @drop.prevent="onDrop"
  >
    <template v-if="section">
      <ItemBreadcrumbs v-if="!isRoot" :ancestors="ancestors" :current="title" />
      <PageHeader :title="title" testid="section-title">
        <template v-if="!isRoot" #actions>
          <ItemActionsMenu :item="section" size="default">
            <ShowInTreeItem :id="section.id" />
            <v-divider />
          </ItemActionsMenu>
        </template>
        <SyncStatus class="mt-1" />
        <div
          v-if="pendingText"
          class="text-body-medium text-medium-emphasis mt-1"
          data-testid="section-pending"
        >
          {{ pendingText }}
        </div>
        <FeedAudienceIndicator v-if="!isRoot" :item="section" labelled class="mt-2" />
      </PageHeader>
      <v-progress-linear
        v-if="uploading"
        indeterminate
        class="mb-2"
        aria-label="Uploading files"
        data-testid="upload-progress"
      />
      <div v-if="dragging" class="section-view__drop text-body-large mb-2" data-testid="drop-zone">
        Drop files here to upload them into this folder
      </div>

      <v-list v-if="entries.length > 0" lines="one" class="app-card-list py-0">
        <v-list-item
          v-for="item in entries"
          :key="item.id"
          :to="linkTo(item)"
          :title="pageMeta.title(item)"
          :subtitle="subtitle(item)"
          :data-testid="`entry-${item.type}`"
        >
          <template #prepend>
            <ResourceThumb
              v-if="item.type === 'resource'"
              :resource="item"
              :size="36"
              class="me-4"
            />
            <span v-else class="section-view__icon me-4">
              <v-icon :icon="pageMeta.icon(item)" :color="colorFor(item)" />
            </span>
          </template>
          <template #append>
            <!-- where it is set: what only inherits it says so in the header already -->
            <FeedAudienceIndicator
              v-if="item.type !== 'resource'"
              :item="item"
              own
              class="me-2"
              data-testid="entry-feed-audience"
            />
            <v-chip
              v-if="item.type === 'document' && pageMeta.meta(item.id).status"
              :prepend-icon="statusIcon(pageMeta.meta(item.id).status)"
              size="small"
              variant="tonal"
              class="mr-2"
              data-testid="entry-status"
            >
              {{ statusLabel(pageMeta.meta(item.id).status!) }}
            </v-chip>
            <PendingIcon v-if="item.type === 'resource'" :resource="item" class="mr-2" />
            <LocalItemIcon v-else :item="item" class="mr-2" />
            <OnlineAvatars
              v-if="item.type === 'document'"
              :users="live.usersOf(item.id)"
              class="mr-1"
            />
            <ItemActionsMenu :item="item">
              <v-list-item
                v-if="item.type === 'resource' && !item.pending"
                :prepend-icon="mdiOpenInNew"
                title="Open in a new tab"
                @click="open(item)"
              />
            </ItemActionsMenu>
          </template>
        </v-list-item>
      </v-list>
      <v-empty-state
        v-else
        title="Nothing here yet"
        text="Use the plus button to create a page or a folder, or upload files."
      />

      <v-menu location="top end">
        <template #activator="{ props: menuProps }">
          <v-fab
            v-bind="menuProps"
            :icon="mdiPlus"
            color="primary"
            class="section-view__fab"
            size="large"
            aria-label="New"
            data-testid="create-fab"
          />
        </template>
        <v-list>
          <v-list-item
            :prepend-icon="mdiFileDocumentPlusOutline"
            title="New page"
            data-testid="create-document"
            @click="actions.newPage(section)"
          />
          <v-list-item
            :prepend-icon="mdiFolderPlusOutline"
            title="New folder"
            data-testid="create-section"
            @click="actions.newFolder(section)"
          />
          <v-list-item
            :prepend-icon="mdiUpload"
            title="Upload files"
            data-testid="upload-files"
            @click="fileInput?.click()"
          />
        </v-list>
      </v-menu>
      <input
        ref="fileInput"
        type="file"
        multiple
        hidden
        data-testid="file-input"
        @change="onFilesChosen"
      />
    </template>

    <v-empty-state
      v-else-if="!tree.loading && tree.root && !lookingUp"
      title="Not found"
      text="This folder does not exist (any more)."
    >
      <template #actions>
        <v-btn color="primary" variant="flat" :to="{ name: 'home' }">To the start page</v-btn>
      </template>
    </v-empty-state>
  </v-container>
</template>

<style scoped>
.section-view__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
}
.section-view__drop {
  border: 2px dashed rgb(var(--v-theme-primary));
  border-radius: var(--md-sys-shape-corner-small);
  padding: var(--app-space-6) var(--app-space-4);
  text-align: center;
  color: rgb(var(--v-theme-primary));
}
.section-view--dragging {
  min-height: 60vh;
}
.section-view__fab {
  position: fixed;
  right: calc(var(--app-space-4) + env(safe-area-inset-right));
  bottom: calc(var(--app-space-4) + env(safe-area-inset-bottom));
  z-index: 5;
}
</style>
