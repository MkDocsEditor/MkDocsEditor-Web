<script setup lang="ts">
import {
  mdiCloseCircleOutline,
  mdiContentCopy,
  mdiDelete,
  mdiDownload,
  mdiFileTreeOutline,
  mdiFolderMoveOutline,
  mdiOpenInNew,
  mdiPencil,
  mdiFileReplaceOutline,
  mdiRefresh,
} from '@mdi/js'
import { computed, defineAsyncComponent, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useRouter } from 'vue-router'

import PageHeader from '@/components/common/PageHeader.vue'
import BacklinksList from '@/components/references/BacklinksList.vue'
import CopySvgButton from '@/components/resources/CopySvgButton.vue'
import ItemBreadcrumbs from '@/components/tree/ItemBreadcrumbs.vue'
import type { ResourceModel } from '@/api'
import { copyText } from '@/services/clipboard'
import { KIND_LABELS, colorFor, formatSize, iconFor, isSvg, resourceKind } from '@/services/icons'
import { downloadResource } from '@/composables/downloadResource'
import { openFile } from '@/composables/useOpenFile'
import { SHOW_IN_TREE_KEY, showInTree } from '@/composables/showInTree'
import { shortcutLabel } from '@/editor/formatting'
import {
  cachedResourceObjectUrl,
  objectUrlBlob,
  resourceBlob,
  resourceObjectUrl,
  resourceVersion,
} from '@/services/resourceUrls'
import { openingKeepsBytes, previewOf } from '@/services/previewBytes'
import { ModelError, isModel, isScad, loadModel, modelRevision } from '@/services/models'
import { MAX_STL_BYTES, boundsOf, formatDimensions, sizeOf } from '@/services/stl'
import type { Mesh } from '@/services/stl'
import { formatDate } from '@/services/time'
import { useAuthStore } from '@/stores/auth'
import { useItemActionsStore } from '@/stores/itemActions'
import { useMoveStore } from '@/stores/move'
import { useNotifyStore } from '@/stores/notify'
import { useTransfersStore } from '@/stores/transfers'
import { useTreeStore } from '@/stores/tree'
import { useUploadsStore } from '@/stores/uploads'

const props = defineProps<{ id: string }>()

/** three.js is large: loaded only for a model. */
const StlViewer = defineAsyncComponent(() => import('@/components/resources/StlViewer.vue'))

const tree = useTreeStore()
const notify = useNotifyStore()
const moveStore = useMoveStore()
const actions = useItemActionsStore()
const transfers = useTransfersStore()
const uploads = useUploadsStore()
const auth = useAuthStore()
/** Rename and move need the server (`docs/offline-resources.md` section 15). */
const offline = computed(() => uploads.serverUnreachable())
const replaceBlocked = computed(() => resource.value && uploads.replaceBlocked(resource.value))
const router = useRouter()
const showInTreeShortcut = shortcutLabel(SHOW_IN_TREE_KEY)

const resource = computed(() => {
  const item = tree.get(props.id)
  return item?.type === 'resource' ? item : undefined
})
/** A file the server does not have yet: shown from this browser, without server calls. */
const pending = computed(() => resource.value?.pending)
const STAGED = 'staged:'
// a staged file got its id from the server: the view follows
watch(
  () => [props.id, uploads.records] as const,
  ([id, records]) => {
    if (!id.startsWith(STAGED)) return
    const record = records.find((r) => r.reservationId === id.slice(STAGED.length))
    if (record?.finalId) void router.replace({ name: 'resource', params: { id: record.finalId } })
  },
  { immediate: true },
)
const ancestors = computed(() => tree.ancestors(props.id))
const kind = computed(() => (resource.value ? resourceKind(resource.value) : 'other'))
/** An STL file, or an OpenSCAD file the backend renders (shown as 3D model and as text). */
const showsModel = computed(
  () => !!resource.value && !resource.value.pending && isModel(resource.value),
)
const scad = computed(() => !!resource.value && isScad(resource.value))
const kindLabel = computed(() =>
  scad.value
    ? '3D model (OpenSCAD)'
    : showsModel.value
      ? '3D model (STL)'
      : KIND_LABELS[kind.value],
)
const path = computed(() => tree.path(props.id))
const modified = computed(() => {
  const time = resource.value?.modtime
  return time && !Number.isNaN(new Date(time).getTime()) ? formatDate(time) : ''
})

/** Images, PDFs, video and audio are shown inline; text files as text. */
const previewUrl = ref<string | null>(null)
const previewText = ref<string | null>(null)
const previewFailed = ref(false)
const MAX_TEXT = 200_000

/** A 3D model: what was read, why it is not shown, and whether this browser can draw it. */
const model = shallowRef<Mesh | null>(null)
const modelProblem = ref<string | null>(null)
/** OpenSCAD's message when it could not render the file. */
const renderError = ref<string | null>(null)
const modelTooLarge = ref(false)
const modelLoading = ref(false)
const noWebGl = ref(false)
const dimensions = computed(() =>
  model.value ? formatDimensions(sizeOf(boundsOf(model.value))) : '',
)

/** Stops the download of the model shown, when another file is shown or the page goes. */
let modelDownload: AbortController | null = null
onBeforeUnmount(() => modelDownload?.abort())

/**
 * Changes when the model must load again: another file, or a new revision of the model (also
 * through the files an OpenSCAD file includes). Not with every load of the tree.
 */
const modelKey = () =>
  resource.value && showsModel.value ? `${resource.value.id} ${modelRevision(resource.value)}` : ''

watch(
  modelKey,
  (key, previous) => {
    // another file (or none, when the page goes), or a newer revision: no more download
    modelDownload?.abort()
    modelDownload = null
    // a new revision of the same file swaps in place: the viewer keeps its view
    const sameFile = !!key && !!previous && key.split(' ')[0] === previous.split(' ')[0]
    // the message of a failed version stays until a new one works
    if (!sameFile || !model.value) {
      model.value = null
      noWebGl.value = false
      modelProblem.value = null
      renderError.value = null
      modelTooLarge.value = false
    }
    modelLoading.value = false
    if (key && resource.value) void showModel(resource.value, () => modelKey() === key)
  },
  { immediate: true },
)

/** Changes when the preview must load again: another resource, or the file was replaced. */
const previewKey = () =>
  resource.value ? `${resource.value.id} ${resourceVersion(resource.value)}` : ''

watch(
  previewKey,
  async (key) => {
    // only the latest request may show its result: an older one may finish last
    const current = () => previewKey() === key
    const id = resource.value?.id
    previewUrl.value = null
    previewText.value = null
    previewFailed.value = false
    if (!id || !resource.value) return
    const item = resource.value
    // another browser has the bytes of a file it still uploads: nothing to show yet
    if (item.pending?.uploader) return
    try {
      const preview = previewOf(item)
      if (preview === 'text') {
        // kept for a replace offline, which names the version it replaces; a large one is not
        const kept = openingKeepsBytes(item) || cachedResourceObjectUrl(item) !== undefined
        const blob = await transfers.track(`Loading “${item.name}”`, async (t) =>
          kept
            ? objectUrlBlob(await resourceObjectUrl(item, t.progress))
            : resourceBlob(item, t.progress),
        )
        const text = await blob.slice(0, MAX_TEXT).text()
        if (current()) previewText.value = text
      } else if (preview === 'url') {
        const url = await transfers.track(`Loading “${item.name}”`, (t) =>
          resourceObjectUrl(item, t.progress),
        )
        if (current()) previewUrl.value = url
      }
    } catch (error) {
      console.warn(`mkdocseditor: no preview of ${id}`, error)
      if (current()) previewFailed.value = true
    }
  },
  { immediate: true },
)

/** Loads the 3D model of a resource, beside its other preview (the source of OpenSCAD). */
async function showModel(item: ResourceModel, current: () => boolean): Promise<void> {
  const download = new AbortController()
  modelDownload = download
  modelLoading.value = true
  try {
    const mesh = await transfers.track(
      scad.value ? `Rendering “${item.name}”` : `Loading “${item.name}”`,
      (t) => loadModel(item, { onProgress: t.progress, signal: download.signal }),
    )
    // a newer revision or another file came meanwhile: this one must not take its place
    if (!current() || download.signal.aborted) return
    model.value = mesh
    modelProblem.value = null
    renderError.value = null
    modelTooLarge.value = false
  } catch (error) {
    if (!current() || download.signal.aborted) return
    if (!(error instanceof ModelError)) previewFailed.value = true
    else if (error.reason === 'too-large') modelTooLarge.value = true
    else if (error.reason === 'render') renderError.value = error.message
    else modelProblem.value = error.message
  } finally {
    if (current()) modelLoading.value = false
  }
}

async function open(): Promise<void> {
  try {
    await openFile(props.id)
  } catch (error) {
    notify.error(error, 'Could not open the file', () => void open())
  }
}

function download(): void {
  if (resource.value) void downloadResource(resource.value)
}

async function copyPath(): Promise<void> {
  if (await copyText(path.value)) notify.success('Path copied')
}
</script>

<template>
  <v-container class="resource-view pb-16">
    <template v-if="resource">
      <ItemBreadcrumbs :ancestors="ancestors" :current="resource.name" />
      <PageHeader :title="resource.name" testid="resource-title">
        <template #icon
          ><v-icon :icon="iconFor(resource)" :color="colorFor(resource)" size="32"
        /></template>
      </PageHeader>

      <v-alert
        v-if="pending"
        :type="pending.state === 'rejected' ? 'error' : 'info'"
        variant="tonal"
        class="mb-4"
        :title="uploads.label(resource)"
        data-testid="resource-pending"
      >
        {{
          pending.uploader
            ? pending.state === 'rejected'
              ? 'The server did not take this file. Only the browser that added it can try again.'
              : 'Only the browser that added this file has it. It shows here once it is uploaded.'
            : pending.replaces
              ? pending.state === 'rejected'
                ? 'The server did not take the new version. It is kept in this browser until you try again or cancel; the server keeps the version before.'
                : 'The new version is kept in this browser until the server has it. It uploads in the background, also after a reload; until then the server has the version before.'
              : pending.state === 'rejected'
                ? 'The server did not take this file. It is kept in this browser until you try again or cancel.'
                : 'This file is kept in this browser until the server has it. It uploads in the background, also after a reload.'
        }}
      </v-alert>

      <div v-if="pending?.uploader" class="d-flex flex-wrap ga-2 mb-4">
        <v-btn :prepend-icon="mdiContentCopy" @click="copyPath">Copy path</v-btn>
        <v-btn
          :prepend-icon="mdiFileTreeOutline"
          :title="`Show in tree (${showInTreeShortcut})`"
          data-testid="show-in-tree"
          @click="showInTree(resource.id)"
        >
          Show in tree
        </v-btn>
      </div>
      <div v-else-if="pending" class="d-flex flex-wrap ga-2 mb-4">
        <v-btn :prepend-icon="mdiDownload" variant="outlined" @click="download">
          Save file elsewhere
        </v-btn>
        <v-btn
          v-if="pending.state === 'rejected'"
          :prepend-icon="mdiRefresh"
          variant="outlined"
          data-testid="resource-upload-retry"
          @click="uploads.retry(pending.reservationId)"
        >
          Try again
        </v-btn>
        <v-btn :prepend-icon="mdiContentCopy" @click="copyPath">Copy path</v-btn>
        <v-btn
          :prepend-icon="mdiFileTreeOutline"
          :title="`Show in tree (${showInTreeShortcut})`"
          data-testid="show-in-tree"
          @click="showInTree(resource.id)"
        >
          Show in tree
        </v-btn>
        <v-btn
          :prepend-icon="mdiCloseCircleOutline"
          color="error"
          data-testid="resource-upload-cancel"
          @click="uploads.askCancel(resource)"
        >
          Cancel upload
        </v-btn>
      </div>
      <div v-else class="d-flex flex-wrap ga-2 mb-4">
        <v-btn
          :prepend-icon="mdiOpenInNew"
          variant="outlined"
          data-testid="resource-open"
          @click="open"
        >
          Open
        </v-btn>
        <v-btn :prepend-icon="mdiDownload" variant="outlined" @click="download">Download</v-btn>
        <v-btn :prepend-icon="mdiContentCopy" @click="copyPath">Copy path</v-btn>
        <v-btn
          :prepend-icon="mdiFileTreeOutline"
          :title="`Show in tree (${showInTreeShortcut})`"
          data-testid="show-in-tree"
          @click="showInTree(resource.id)"
        >
          Show in tree
        </v-btn>
        <v-btn
          v-if="auth.role !== 'reader'"
          :prepend-icon="mdiFileReplaceOutline"
          :disabled="!!replaceBlocked"
          data-testid="resource-replace"
          @click="actions.chooseReplacement(resource)"
        >
          Replace
        </v-btn>
        <v-btn
          :prepend-icon="mdiPencil"
          :disabled="offline"
          :title="offline ? 'Needs a connection to the server' : undefined"
          data-testid="resource-rename"
          @click="moveStore.rename(resource)"
        >
          Rename
        </v-btn>
        <v-btn
          :prepend-icon="mdiFolderMoveOutline"
          :disabled="offline"
          :title="offline ? 'Needs a connection to the server' : undefined"
          data-testid="resource-move"
          @click="moveStore.open(resource)"
        >
          Move
        </v-btn>
        <v-btn
          :prepend-icon="mdiDelete"
          color="error"
          data-testid="resource-delete"
          @click="actions.remove(resource)"
        >
          Delete
        </v-btn>
        <p
          v-if="auth.role !== 'reader' && replaceBlocked"
          class="w-100 text-body-small text-medium-emphasis"
          data-testid="resource-replace-blocked"
        >
          {{ replaceBlocked }}
        </p>
      </div>

      <v-card variant="outlined" class="mb-4">
        <v-list lines="one">
          <v-list-item title="Kind" :subtitle="kindLabel" />
          <v-list-item title="Size" :subtitle="formatSize(resource.filesize)" />
          <v-list-item v-if="modified" title="Modified" :subtitle="modified" />
          <v-list-item title="Path" :subtitle="path" data-testid="resource-path" />
        </v-list>
      </v-card>

      <v-card v-if="!pending" variant="outlined" class="mb-4">
        <v-card-subtitle class="pt-4">Used by</v-card-subtitle>
        <BacklinksList :id="resource.id" type="resource" :reload-key="tree.root" />
      </v-card>

      <div class="resource-view__preview" data-testid="resource-preview">
        <div v-if="showsModel" class="resource-view__model mb-4" data-testid="resource-model">
          <!-- a new version that failed shows its message over the last one that worked -->
          <v-alert
            v-if="modelTooLarge"
            type="info"
            variant="tonal"
            class="mb-2"
            data-testid="stl-too-large"
          >
            This model is larger than {{ formatSize(MAX_STL_BYTES) }}, too large to show here.
            <template #append>
              <v-btn variant="outlined" :prepend-icon="mdiDownload" @click="download">
                Download
              </v-btn>
            </template>
          </v-alert>
          <v-alert
            v-else-if="renderError !== null"
            type="warning"
            variant="tonal"
            class="mb-2"
            :title="
              model
                ? 'OpenSCAD could not render the new version: this is the last one that rendered'
                : 'OpenSCAD could not render the model'
            "
            data-testid="model-render-error"
          >
            <pre class="resource-view__render-error">{{ renderError }}</pre>
          </v-alert>
          <v-alert v-else-if="modelProblem" type="warning" class="mb-2" data-testid="stl-problem">
            The model could not be read: {{ modelProblem }}
          </v-alert>
          <template v-if="model">
            <p class="text-body-medium mb-2" data-testid="stl-dimensions">
              {{ dimensions }} · {{ model.triangles.toLocaleString('en') }} triangles
            </p>
            <v-alert v-if="noWebGl" type="info" variant="tonal" data-testid="stl-no-webgl">
              This browser cannot draw 3D models (no WebGL). Download the file to look at it.
            </v-alert>
            <div v-else class="resource-view__viewer">
              <StlViewer :mesh="model" @failed="noWebGl = true" />
              <v-progress-linear
                v-if="modelLoading"
                indeterminate
                class="resource-view__reloading"
                aria-label="Loading the new version of the model"
                data-testid="model-reloading"
              />
            </div>
            <p class="text-body-small text-medium-emphasis mt-1">
              Drag to turn, scroll or pinch to zoom, right-drag or two fingers to move. Squares are
              10 mm.
            </p>
          </template>
          <div
            v-else-if="modelLoading"
            class="d-flex align-center ga-2 text-body-medium"
            data-testid="model-loading"
          >
            <v-progress-circular indeterminate size="20" width="2" />
            {{ scad ? 'Rendering the model with OpenSCAD …' : 'Loading the model …' }}
          </div>
        </div>
        <div v-if="previewUrl && kind === 'image'" class="resource-view__image">
          <img :src="previewUrl" :alt="resource.name" />
          <CopySvgButton
            v-if="isSvg(resource) && !pending"
            :resource="resource"
            class="resource-view__copy-svg"
          />
        </div>
        <object
          v-else-if="previewUrl && kind === 'pdf'"
          :data="previewUrl"
          type="application/pdf"
          class="resource-view__pdf"
        >
          <p class="pa-4">This browser cannot show PDFs inline. Use “Open”.</p>
        </object>
        <video v-else-if="previewUrl && kind === 'video'" :src="previewUrl" controls />
        <audio v-else-if="previewUrl && kind === 'audio'" :src="previewUrl" controls />
        <pre v-else-if="previewText !== null" class="resource-view__text">{{ previewText }}</pre>
        <v-alert v-else-if="previewFailed" type="warning">
          The preview could not be loaded.
        </v-alert>
      </div>
    </template>

    <v-empty-state
      v-else-if="!tree.loading && tree.root"
      title="Not found"
      text="This file does not exist (any more)."
    >
      <template #actions>
        <v-btn color="primary" variant="flat" :to="{ name: 'home' }">To the start page</v-btn>
      </template>
    </v-empty-state>
  </v-container>
</template>

<style scoped>
.resource-view__viewer {
  position: relative;
}
.resource-view__reloading {
  position: absolute;
  inset: 0 0 auto;
}
.resource-view__render-error {
  white-space: pre-wrap;
  font-family: var(--app-font-mono);
  font-size: var(--md-sys-typescale-body-small-size);
  margin: 0;
}
.resource-view__image {
  position: relative;
  width: fit-content;
}
.resource-view__copy-svg {
  position: absolute;
  top: 8px;
  right: 8px;
  opacity: 0;
  transition: opacity 0.15s;
}
.resource-view__image:hover .resource-view__copy-svg,
.resource-view__copy-svg:focus-visible {
  opacity: 1;
}
.resource-view__preview img,
.resource-view__preview video {
  max-width: 100%;
  max-height: 70vh;
  border-radius: var(--md-sys-shape-corner-small);
  display: block;
}
.resource-view__preview audio {
  width: 100%;
}
.resource-view__pdf {
  width: 100%;
  height: 75vh;
  border-radius: var(--md-sys-shape-corner-small);
}
.resource-view__text {
  font-family: var(--app-font-mono);
  font-size: var(--md-sys-typescale-body-medium-size);
  white-space: pre-wrap;
  word-break: break-word;
  padding: var(--app-space-2) var(--app-space-4);
  border-radius: var(--md-sys-shape-corner-small);
  background: rgb(var(--v-theme-code-code-background));
  color: rgb(var(--v-theme-code-text));
  max-height: 70vh;
  overflow: auto;
}
</style>
