<script setup lang="ts">
import { mdiChevronDown, mdiChevronRight, mdiEyeOffOutline } from '@mdi/js'
import { computed } from 'vue'

import type { SectionModel, TreeItem } from '@/api'
import { colorFor, iconFor } from '@/services/icons'
import { statusIcon, statusLabel } from '@/services/materialIcons'
import { useFeedAudiencesStore } from '@/stores/feedAudiences'
import { useMoveStore } from '@/stores/move'
import { usePageMetaStore } from '@/stores/pageMeta'
import { useTreeStore } from '@/stores/tree'
import { sortByName } from '@/services/treeIndex'

import { canDropInto, dragged, dropTarget } from './dragState'
import ItemActionsMenu from './ItemActionsMenu.vue'

const props = defineProps<{
  section: SectionModel
  depth: number
  activeId?: string
  opened: Set<string>
  /** Also list the files (resources) of each folder. */
  showFiles?: boolean
}>()
const emit = defineEmits<{ toggle: [id: string]; navigate: [] }>()

const subsections = computed(() => sortByName(props.section.subsections))
const pageMeta = usePageMetaStore()
// listed by the name they show, the title from the front matter
const documents = computed(() =>
  sortByName(
    props.section.documents.map((doc) => ({
      doc,
      name: pageMeta.title(doc),
      status: pageMeta.meta(doc.id).status,
    })),
  ),
)
const resources = computed(() => (props.showFiles ? sortByName(props.section.resources) : []))
// the indent of the rows comes from the depth, in the styles: smaller with a mouse
const indent = computed(() => ({ '--tree-depth': props.depth }))

/** The full name and the folders of a row as its tooltip, when the name is cut off. */
function onPointerEnter(event: PointerEvent, item: TreeItem, name: string): void {
  const row = event.currentTarget as HTMLElement
  const title = row.querySelector<HTMLElement>('.v-list-item-title')
  if (!title) return
  const box = row.closest('.v-navigation-drawer__content')?.getBoundingClientRect()
  const cut =
    title.scrollWidth > title.clientWidth ||
    (box !== undefined && title.getBoundingClientRect().right > box.right)
  if (!cut) {
    row.removeAttribute('title')
    return
  }
  const path = tree
    .ancestors(item.id)
    .slice(1)
    .map((section) => section.name)
  row.title = path.length > 0 ? `${name}\n${path.join(' › ')}` : name
}

// Drag and drop: drag any item onto a folder to move it there (the move dialog opens with a
// preview of the link changes).
const tree = useTreeStore()
const move = useMoveStore()

// folders whose changes What's going on shows to some accounts only
const audiences = useFeedAudiencesStore()
audiences.ensureLoaded()
function audienceHint(section: SectionModel): string | undefined {
  if (!audiences.available) return undefined
  const { audience } = audiences.resolve(section)
  if (audience === 'everyone') return undefined
  return `Changes shown in What’s going on: ${audiences.describe(audience)}`
}

function onDragStart(event: DragEvent, item: TreeItem): void {
  dragged.value = item
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', item.name)
  }
}

function onDragEnd(): void {
  dragged.value = null
  dropTarget.value = null
}

function onDragOver(event: DragEvent, section: SectionModel): void {
  if (!canDropInto(tree, dragged.value, section.id)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  dropTarget.value = section.id
}

function onDragLeave(section: SectionModel): void {
  if (dropTarget.value === section.id) dropTarget.value = null
}

/** A right click opens the actions of the row, as its ⋮ button does. */
function onContextMenu(event: MouseEvent): void {
  const button = (event.currentTarget as HTMLElement).querySelector<HTMLElement>(
    '.nav-tree__actions',
  )
  if (!button) return
  event.preventDefault()
  button.click()
}

function onDrop(event: DragEvent, section: SectionModel): void {
  const item = dragged.value
  onDragEnd()
  if (!canDropInto(tree, item, section.id)) return
  event.preventDefault()
  move.open(item, section.id)
}
</script>

<template>
  <template v-for="sub in subsections" :key="sub.id">
    <v-list-item
      :to="{ name: 'section', params: { id: sub.id } }"
      :active="sub.id === activeId"
      :style="indent"
      density="compact"
      :title="sub.name"
      class="nav-tree__row"
      :class="{ 'nav-tree__drop': dropTarget === sub.id }"
      draggable="true"
      :data-item-id="sub.id"
      data-testid="tree-section"
      @click="emit('navigate')"
      @dragstart="onDragStart($event, sub)"
      @dragend="onDragEnd"
      @dragover="onDragOver($event, sub)"
      @dragleave="onDragLeave(sub)"
      @drop="onDrop($event, sub)"
      @contextmenu="onContextMenu"
      @pointerenter="onPointerEnter($event, sub, sub.name)"
    >
      <template #append>
        <ItemActionsMenu :item="sub" size="x-small" class="nav-tree__actions" />
      </template>
      <template #prepend>
        <v-btn
          :icon="opened.has(sub.id) ? mdiChevronDown : mdiChevronRight"
          size="x-small"
          :aria-label="opened.has(sub.id) ? 'Collapse' : 'Expand'"
          @click.stop.prevent="emit('toggle', sub.id)"
        />
        <span
          v-if="audienceHint(sub)"
          :title="audienceHint(sub)"
          class="me-2 nav-tree__audience"
          data-testid="tree-feed-audience"
        >
          <v-badge
            :icon="mdiEyeOffOutline"
            color="surface-variant"
            location="bottom end"
            offset-x="2"
            offset-y="2"
          >
            <v-icon :icon="iconFor(sub)" :color="colorFor(sub)" size="small" />
          </v-badge>
        </span>
        <v-icon v-else :icon="iconFor(sub)" :color="colorFor(sub)" size="small" class="me-2" />
      </template>
    </v-list-item>
    <NavTree
      v-if="opened.has(sub.id)"
      :section="sub"
      :depth="depth + 1"
      :active-id="activeId"
      :opened="opened"
      :show-files="showFiles"
      @toggle="(id: string) => emit('toggle', id)"
      @navigate="emit('navigate')"
    />
  </template>
  <v-list-item
    v-for="{ doc, name, status } in documents"
    :key="doc.id"
    :to="{ name: 'document', params: { id: doc.id } }"
    :active="doc.id === activeId"
    :style="indent"
    density="compact"
    :title="name"
    class="nav-tree__row"
    draggable="true"
    :data-item-id="doc.id"
    data-testid="tree-document"
    @click="emit('navigate')"
    @dragstart="onDragStart($event, doc)"
    @dragend="onDragEnd"
    @contextmenu="onContextMenu"
    @pointerenter="onPointerEnter($event, doc, name)"
  >
    <template #append>
      <v-icon
        v-if="statusIcon(status)"
        :icon="statusIcon(status)"
        :aria-label="statusLabel(status!)"
        :title="statusLabel(status!)"
        size="x-small"
        class="nav-tree__status"
        data-testid="tree-document-status"
      />
      <ItemActionsMenu :item="doc" size="x-small" class="nav-tree__actions" />
    </template>
    <template #prepend>
      <span class="nav-tree__spacer" />
      <v-icon :icon="pageMeta.icon(doc)" :color="colorFor(doc)" size="small" class="me-2" />
    </template>
  </v-list-item>
  <v-list-item
    v-for="resource in resources"
    :key="resource.id"
    :to="{ name: 'resource', params: { id: resource.id } }"
    :active="resource.id === activeId"
    :style="indent"
    density="compact"
    class="nav-tree__row nav-tree__file"
    :title="resource.name"
    draggable="true"
    :data-item-id="resource.id"
    data-testid="tree-resource"
    @click="emit('navigate')"
    @dragstart="onDragStart($event, resource)"
    @dragend="onDragEnd"
    @contextmenu="onContextMenu"
    @pointerenter="onPointerEnter($event, resource, resource.name)"
  >
    <template #append>
      <ItemActionsMenu :item="resource" size="x-small" class="nav-tree__actions" />
    </template>
    <template #prepend>
      <span class="nav-tree__spacer" />
      <v-icon :icon="iconFor(resource)" :color="colorFor(resource)" size="small" class="me-2" />
    </template>
  </v-list-item>
</template>

<style scoped>
:deep(.v-list-item__spacer) {
  width: var(--app-space-1) !important;
}
.nav-tree__spacer {
  display: inline-block;
  width: 28px;
}
/* A folder that accepts the dragged item. */
.nav-tree__drop {
  outline: 2px dashed rgb(var(--v-theme-primary));
  outline-offset: -2px;
  background: rgba(var(--v-theme-primary), 0.08);
}
/* The ⋮ of a row shows while it is pointed at, focused, or open; always without a mouse. */
:deep(.nav-tree__actions) {
  opacity: 0;
  transition: opacity 100ms;
}
.v-list-item:hover :deep(.nav-tree__actions),
.v-list-item:focus-within :deep(.nav-tree__actions),
:deep(.nav-tree__actions[aria-expanded='true']) {
  opacity: 1;
}
@media (hover: none) {
  :deep(.nav-tree__actions) {
    opacity: 1;
  }
}
/* 16px per level, rows large enough for a finger. */
.nav-tree__row {
  --tree-start: var(--app-space-2);
  --tree-level: var(--app-space-4);
  padding-inline-start: calc(var(--tree-start) + var(--tree-depth) * var(--tree-level)) !important;
}
/*
 * With a mouse the tree is compact, so that names have room: 12px per level with a guide line
 * under each open folder, lower rows, a smaller expand button, and the ⋮ lies over the end of
 * the row instead of keeping its width free; it shows as before (pointed at, focused, open).
 */
@media (pointer: fine) {
  .nav-tree__row {
    --tree-start: var(--app-space-1);
    --tree-level: calc(var(--app-space-1) * 3);
    min-height: var(--app-space-8) !important;
    padding-inline-end: var(--app-space-1) !important;
    /* a line under the middle of the expand button of each folder above */
    background-image: repeating-linear-gradient(
      to right,
      rgba(var(--v-theme-on-surface), 0.14) 0 1px,
      transparent 1px var(--tree-level)
    );
    background-position: 15px 0;
    background-size: calc(var(--tree-depth) * var(--tree-level)) 100%;
    background-repeat: no-repeat;
  }
  .nav-tree__row :deep(.v-list-item__prepend > .v-btn) {
    width: 22px;
    height: 22px;
  }
  .nav-tree__spacer {
    width: 22px;
  }
  /* the tree is as wide as its names (see useFitWidth): no ellipsis, it scrolls sideways */
  .nav-tree__row :deep(.v-list-item-title) {
    overflow: visible;
    text-overflow: clip;
  }
  .nav-tree__row :deep(.nav-tree__actions) {
    position: absolute;
    inset-inline-end: var(--app-space-1);
    top: 50%;
    translate: 0 -50%;
    max-width: none;
    background: rgb(var(--v-theme-surface));
  }
}
/* The page status of the front matter, quiet like in Material's navigation. */
.nav-tree__status {
  color: rgb(var(--v-theme-on-surface-variant));
}
/* Files are secondary in the tree: smaller and quieter than pages. */
.nav-tree__file :deep(.v-list-item-title) {
  font-size: var(--md-sys-typescale-body-medium-size);
  color: rgb(var(--v-theme-on-surface-variant));
}
</style>
